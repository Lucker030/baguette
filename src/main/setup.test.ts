import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderMeta } from '../shared/types'

// setup.ts runs other programs on the user's behalf. What is pinned here is
// how: argv arrays only, .cmd shims through a correctly escaped cmd.exe line,
// WSL installs through a constant `bash -lic` payload — and how the CLIs'
// answers are read.

let userData: string

vi.mock('electron', () => ({
  app: { getPath: () => userData, isPackaged: false, getAppPath: () => userData }
}))

/** Every execFile call, and what the fake answers with. */
const calls: { file: string; args: string[]; opts: Record<string, unknown> }[] = []
let answer: (file: string, args: string[]) => { err?: unknown; stdout?: string; stderr?: string } = () => ({})

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: (
    file: string,
    args: string[],
    opts: Record<string, unknown>,
    cb: (err: unknown, stdout: string, stderr: string) => void
  ) => {
    calls.push({ file, args, opts })
    const a = answer(file, args)
    setImmediate(() => cb(a.err ?? null, a.stdout ?? '', a.stderr ?? ''))
  },
  execFileSync: () => {
    throw new Error('no sync child processes in these tests')
  }
}))

let metas: ProviderMeta[] = []
vi.mock('./providers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./providers')>()),
  warmProviderCache: async () => {},
  listProviders: () => metas,
  which: (name: string) => (name === 'node' ? 'C:\\nodejs\\node.exe' : name === 'npm' ? 'C:\\nodejs\\npm.cmd' : undefined)
}))

const meta = (id: ProviderMeta['id'], over: Partial<ProviderMeta> = {}): ProviderMeta => ({
  id,
  label: id,
  available: false,
  wslAvailable: false,
  pref: 'auto',
  ...over
})

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'bg-setup-'))
  calls.length = 0
  answer = () => ({})
  metas = []
  vi.resetModules()
})

afterEach(() => rmSync(userData, { recursive: true, force: true }))

describe('quoteCmdArg', () => {
  it('quotes for CommandLineToArgvW, then escapes cmd metacharacters', async () => {
    const { quoteCmdArg } = await import('./setup')
    expect(quoteCmdArg('plain', false)).toBe('^"plain^"')
    expect(quoteCmdArg('a b', false)).toBe('^"a^ b^"')
    // A quote inside: backslash-escaped for the program, ^-escaped for cmd.
    expect(quoteCmdArg('say "hi"', false)).toBe('^"say^ \\^"hi\\^"^"')
    // Trailing backslashes are doubled so they don't escape the closing quote.
    expect(quoteCmdArg('C:\\dir\\', false)).toBe('^"C:\\dir\\\\^"')
  })

  it('neutralises everything cmd would act on, twice for a .cmd shim', async () => {
    const { quoteCmdArg } = await import('./setup')
    const evil = 'x & calc | %PATH% ^ < > !'
    const once = quoteCmdArg(evil, false)
    for (const ch of ['&', '|', '%', '<', '>', '!']) {
      expect(once).not.toMatch(new RegExp(`(^|[^^])\\${ch}`))
    }
    expect(quoteCmdArg('&', true)).toBe('^^^"^^^&^^^"')
  })
})

describe('cliInvocation', () => {
  it('runs an .exe directly with its argv untouched', async () => {
    const { cliInvocation } = await import('./setup')
    expect(cliInvocation('C:\\x\\claude.exe', ['mcp', 'list'], 'cmd.exe', 'win32')).toEqual({
      file: 'C:\\x\\claude.exe',
      args: ['mcp', 'list'],
      verbatim: false
    })
  })

  it('runs a .cmd shim through cmd.exe /d /s /c with a quoted, verbatim line', async () => {
    const { cliInvocation } = await import('./setup')
    const inv = cliInvocation('C:\\npm\\claude.cmd', ['mcp', 'add', 'C:\\Program Files\\b.exe'], 'C:\\Windows\\cmd.exe', 'win32')
    expect(inv.file).toBe('C:\\Windows\\cmd.exe')
    expect(inv.verbatim).toBe(true)
    expect(inv.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
    expect(inv.args[3]).toBe('"C:\\npm\\claude.cmd ^^^"mcp^^^" ^^^"add^^^" ^^^"C:\\Program^^^ Files\\b.exe^^^""')
  })

  it('leaves .cmd alone off Windows', async () => {
    const { cliInvocation, isCmdShim } = await import('./setup')
    expect(isCmdShim('x.CMD', 'win32')).toBe(true)
    expect(isCmdShim('x.bat', 'linux')).toBe(false)
    expect(cliInvocation('/usr/bin/x.cmd', ['a'], 'cmd.exe', 'linux').file).toBe('/usr/bin/x.cmd')
  })
})

describe('execCli', () => {
  it('collects output, hides the window and never rejects', async () => {
    const { execCli } = await import('./setup')
    answer = () => ({ stdout: '1.2.3\n' })
    const ok = await execCli('C:\\x\\tool.exe', ['--version'], { timeoutMs: 1234 })
    expect(ok).toMatchObject({ code: 0, stdout: '1.2.3\n', timedOut: false })
    expect(calls[0].opts).toMatchObject({ timeout: 1234, windowsHide: true })

    answer = () => ({ err: Object.assign(new Error('exit 1'), { code: 1 }), stderr: 'nope' })
    expect(await execCli('C:\\x\\tool.exe', [])).toMatchObject({ code: 1, stderr: 'nope' })

    answer = () => ({ err: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) })
    const missing = await execCli('C:\\x\\gone.exe', [])
    expect(missing.code).toBeNull()
    expect(missing.error).toContain('ENOENT')
  })
})

describe('reading the CLIs', () => {
  const r = (stdout: string, code = 0) => ({ code, stdout, stderr: '', timedOut: false })

  it('parses claude auth status, JSON or prose', async () => {
    const { parseClaudeAuth } = await import('./setup')
    expect(parseClaudeAuth(r('{"loggedIn": true, "authMethod": "claude.ai"}'))).toBe('ok')
    expect(parseClaudeAuth(r('{"loggedIn":false}', 1))).toBe('needsLogin')
    expect(parseClaudeAuth(r('Not logged in. Please run /login', 1))).toBe('needsLogin')
    expect(parseClaudeAuth(r("error: unknown command 'auth'", 1))).toBe('unknown')
  })

  it('parses codex login status', async () => {
    const { parseCodexLogin } = await import('./setup')
    expect(parseCodexLogin(r('Logged in using ChatGPT'))).toBe('ok')
    expect(parseCodexLogin(r('Not logged in', 1))).toBe('needsLogin')
    expect(parseCodexLogin(r('', 1))).toBe('unknown')
  })

  it('finds baguette in mcp list output of either shape', async () => {
    const { mcpListHasBaguette } = await import('./setup')
    expect(mcpListHasBaguette('Checking MCP server health…\n\nbaguette: C:\\b.exe C:\\mcp.js - ✓ Connected')).toBe(true)
    expect(mcpListHasBaguette('Name      Command\nbaguette  C:\\b.exe')).toBe(true)
    expect(mcpListHasBaguette('other: x\nnot-baguette: y\nbaguettes2: z')).toBe(false)
    expect(mcpListHasBaguette('No MCP servers configured.')).toBe(false)
  })
})

describe('MCP registration argv', () => {
  const m = { exe: 'C:\\Apps\\baguette.exe', script: 'C:\\Apps\\mcp.js', bridgeFile: 'C:\\data\\agent-bridge.json' }

  it("is each CLI's own mcp add, with the server's command as separate words", async () => {
    const { mcpAddArgs, mcpRemoveArgs } = await import('./setup')
    expect(mcpAddArgs('claude', m)).toEqual([
      'mcp', 'add', 'baguette', '-s', 'user', '-e', 'ELECTRON_RUN_AS_NODE=1', '--', m.exe, m.script, m.bridgeFile
    ])
    expect(mcpAddArgs('codex', m)).toEqual([
      'mcp', 'add', 'baguette', '--env', 'ELECTRON_RUN_AS_NODE=1', '--', m.exe, m.script, m.bridgeFile
    ])
    expect(mcpAddArgs('antigravity', m)).toEqual([
      'mcp', 'add', '--env', 'ELECTRON_RUN_AS_NODE=1', 'baguette', m.exe, m.script, m.bridgeFile
    ])
    expect(mcpRemoveArgs('claude')).toEqual(['mcp', 'remove', 'baguette', '-s', 'user'])
  })

  it('refuses any CLI not on the list, before running anything', async () => {
    const { registerMcp } = await import('./setup')
    for (const bad of ['copilot', 'shell', 'claude; calc', 42, null]) {
      await expect(registerMcp(bad, m)).rejects.toThrow('不支援的 CLI')
    }
    expect(calls).toEqual([])
  })

  it('removes then adds through the CLI, and refuses a WSL install', async () => {
    metas = [
      meta('claude', { available: true, command: 'C:\\npm\\claude.cmd', runtime: 'windows' }),
      meta('codex', { available: true, command: 'C:\\Windows\\System32\\wsl.exe', runtime: 'wsl' })
    ]
    answer = (_f, args) => ({ stdout: args.join(' ').includes('list') ? 'baguette: ok' : '' })
    const { registerMcp } = await import('./setup')
    const report = await registerMcp('claude', m)
    const lines = calls.map((c) => c.args[3] ?? '')
    expect(lines[0]).toContain('remove')
    expect(lines[1]).toContain('add')
    // `=` is a cmd separator too, so it arrives ^-escaped (twice, for the shim).
    expect(lines[1]).toContain('^^^"ELECTRON_RUN_AS_NODE^^^=1^^^"')
    expect(report.claude).toBe('registered')
    expect(report.antigravity).toBe('unavailable')
    await expect(registerMcp('codex', m)).rejects.toThrow('WSL')
  })

  it('surfaces the CLI’s own error when mcp add fails', async () => {
    metas = [meta('claude', { available: true, command: 'C:\\x\\claude.exe', runtime: 'windows' })]
    answer = (_f, args) =>
      args[1] === 'add' ? { err: Object.assign(new Error('x'), { code: 1 }), stderr: 'MCP server baguette already exists' } : {}
    const { registerMcp } = await import('./setup')
    await expect(registerMcp('claude', m)).rejects.toThrow('already exists')
  })
})

describe('checkAuthStatus / checkEnvironment', () => {
  it('asks claude and codex, a WSL install through a constant bash -lic payload', async () => {
    metas = [
      meta('claude', { available: true, command: 'C:\\x\\claude.exe', runtime: 'windows' }),
      meta('codex', { available: true, command: 'C:\\Windows\\System32\\wsl.exe', runtime: 'wsl' })
    ]
    answer = (file) => (/claude/.test(file) ? { stdout: '{"loggedIn": true}' } : { stdout: 'Not logged in' })
    const { checkAuthStatus } = await import('./setup')
    expect(await checkAuthStatus()).toEqual({ claude: 'ok', codex: 'needsLogin', copilot: 'unknown', antigravity: 'unknown' })
    const wsl = calls.find((c) => /wsl/.test(c.file))!
    expect(wsl.args).toEqual(['--', 'bash', '-lic', "exec codex 'login' 'status'"])
    expect(calls.find((c) => /claude/.test(c.file))?.args).toEqual(['auth', 'status'])
  })

  it('reports tools with versions and an install command for each missing one', async () => {
    metas = [meta('claude', { available: true, command: 'C:\\x\\claude.exe', runtime: 'windows' })]
    answer = (file) => ({ stdout: /node\.exe/.test(file) ? 'v22.12.0\n' : /claude/.test(file) ? '2.0.1 (Claude Code)\n' : '10.9.0\n' })
    const { checkEnvironment } = await import('./setup')
    const { tools } = await checkEnvironment()
    const by = Object.fromEntries(tools.map((t) => [t.id, t]))
    expect(by.node).toMatchObject({ available: true, version: 'v22.12.0' })
    expect(by.npm).toMatchObject({ available: true, version: '10.9.0' })
    expect(by.git).toMatchObject({ available: false, install: 'winget install -e --id Git.Git' })
    expect(by.claude).toMatchObject({ available: true, version: '2.0.1 (Claude Code)', kind: 'cli' })
    expect(by.codex).toMatchObject({ available: false, install: 'npm.cmd install -g @openai/codex' })
    expect(by.antigravity.install).toContain('antigravity.google/cli/install.ps1')
    // npm.cmd ran through cmd.exe, not directly.
    expect(calls.find((c) => c.args.join(' ').includes('npm.cmd'))?.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
  })
})

describe('INSTALL commands', () => {
  it('never calls a bare `npm` (npm.ps1 is blocked by a Restricted execution policy)', async () => {
    const { INSTALL } = await import('./setup')
    for (const [id, v] of Object.entries(INSTALL)) {
      if (v.install) expect(v.install, id).not.toMatch(/(^|[\s;&|])npm\s/)
    }
  })

  it('gives every AI CLI, agy included, an install command', async () => {
    const { INSTALL } = await import('./setup')
    for (const id of ['claude', 'codex', 'copilot', 'antigravity'] as const) expect(INSTALL[id].install, id).toBeTruthy()
    expect(INSTALL.antigravity.install).toContain('https://antigravity.google/cli/install.ps1')
  })
})
