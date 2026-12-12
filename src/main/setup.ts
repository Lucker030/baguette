import { execFile } from 'node:child_process'
import type {
  McpCli,
  Provider,
  SetupAuthReport,
  SetupAuthState,
  SetupEnvReport,
  SetupMcpReport,
  SetupToolId,
  SetupToolStatus
} from '../shared/types'
import { MCP_CLIS, isMcpCli } from '../shared/types'
import { describeError, log } from './log'
import { cliName, listProviders, warmProviderCache, which, wslEnvPairs } from './providers'
import { currentAccountFor, resolveAccountDir } from './settings'

// The setup wizard's checks (renderer: SetupWizard.tsx): which tools and AI
// CLIs are installed, whether each CLI is signed in, and whether baguette's
// MCP server (mcp.ts) is registered with it — plus registering it.
//
// Everything here runs child processes, so all of it is async (never
// execFileSync: a cold WSL or a slow `npm` would freeze the whole app) and
// every call is capped by a timeout. Arguments always go through argv arrays;
// no string from anywhere is ever pasted into a shell command line except
// through quoteCmdArg below, which exists for the one place Windows forces
// a command line on us (.cmd shims).

export interface CliResult {
  /** Exit code, or null when it was killed / never started. */
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  /** Why it couldn't run at all (ENOENT …). */
  error?: string
}

// ---- running .exe and .cmd alike ---------------------------------------------------

/** Characters cmd.exe gives a meaning to; each gets a `^` in front. */
const CMD_META = /([()\][%!^"`<>&|;, *+=])/g

/**
 * One argument for a `cmd.exe /d /s /c "<line>"` command line — the same
 * escaping cross-spawn uses. First CommandLineToArgvW quoting (the program
 * behind the shim parses its argv that way: backslashes before a quote are
 * doubled, the quote escaped), then cmd's own metacharacters `^`-escaped.
 * `doubleEscape` escapes them twice, for a .cmd shim: cmd reads the line
 * once to run the shim, and the shim's `%*` is read again when it runs the
 * real program (npm's shims do exactly that).
 */
export function quoteCmdArg(arg: string, doubleEscape: boolean): string {
  let s = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')
  s = `"${s}"`.replace(CMD_META, '^$1')
  if (doubleEscape) s = s.replace(CMD_META, '^$1')
  return s
}

/** A .cmd / .bat, which Windows can only start through cmd.exe. */
export function isCmdShim(bin: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(bin)
}

/**
 * What to hand execFile for `bin args…`. An .exe runs directly; a .cmd shim
 * (npm's `claude.cmd`, `codex.cmd`) goes through `cmd.exe /d /s /c "…"` with
 * every argument quoted by quoteCmdArg, and windowsVerbatimArguments so Node
 * doesn't quote the already-quoted line a second time.
 */
export function cliInvocation(
  bin: string,
  args: string[],
  comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe',
  platform: NodeJS.Platform = process.platform
): { file: string; args: string[]; verbatim: boolean } {
  if (!isCmdShim(bin, platform)) return { file: bin, args, verbatim: false }
  const line = [bin.replace(CMD_META, '^$1'), ...args.map((a) => quoteCmdArg(a, true))].join(' ')
  return { file: comspec, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
}

/** Run a CLI (an .exe or a .cmd shim) and collect its output. Never rejects. */
export function execCli(
  bin: string,
  args: string[],
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<CliResult> {
  const inv = cliInvocation(bin, args)
  return new Promise((resolve) => {
    execFile(
      inv.file,
      inv.args,
      {
        timeout: opts.timeoutMs ?? 10_000,
        windowsHide: true,
        windowsVerbatimArguments: inv.verbatim,
        env: opts.env ?? process.env,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024
      },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }) | null
        resolve({
          code: e ? (typeof e.code === 'number' ? e.code : null) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          timedOut: !!e?.killed && !!e.signal,
          ...(e && typeof e.code !== 'number' ? { error: describeError(e) } : {})
        })
      }
    )
  })
}

// ---- the AI CLIs, wherever they are installed ------------------------------------------

type AiCli = Exclude<Provider, 'shell'>
const AI_CLIS: AiCli[] = ['claude', 'codex', 'copilot', 'antigravity']

/** How to reach an installed CLI: its Windows binary, or through wsl.exe. */
type CliTarget = { runtime: 'windows'; command: string } | { runtime: 'wsl'; wsl: string; name: string }

async function cliTargets(): Promise<Record<AiCli, CliTarget | null>> {
  await warmProviderCache()
  const metas = listProviders()
  const out = {} as Record<AiCli, CliTarget | null>
  for (const id of AI_CLIS) {
    const m = metas.find((p) => p.id === id)
    out[id] =
      !m?.available || !m.command
        ? null
        : m.runtime === 'wsl'
          ? { runtime: 'wsl', wsl: m.command, name: cliName(id) }
          : { runtime: 'windows', command: m.command }
  }
  return out
}

/** Single-quoted for bash, whatever it contains. */
function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/**
 * Run `<cli> args…`. A WSL install goes through `bash -lic` (see
 * providers.ts for why), with the account dir passed by `env` because Windows
 * env doesn't cross into the distro.
 */
function runCli(
  t: CliTarget,
  args: string[],
  opts: { timeoutMs: number; accountEnv?: { name: string; dir: string } }
): Promise<CliResult> {
  if (t.runtime === 'windows') {
    const env = { ...process.env, ...(opts.accountEnv ? { [opts.accountEnv.name]: opts.accountEnv.dir } : {}) }
    return execCli(t.command, args, { timeoutMs: opts.timeoutMs, env })
  }
  const pairs = wslEnvPairs(opts.accountEnv)
  const payload = `exec ${t.name} ${args.map(shq).join(' ')}`
  return execCli(t.wsl, ['--', ...(pairs.length ? ['env', ...pairs] : []), 'bash', '-lic', payload], {
    timeoutMs: opts.timeoutMs
  })
}

/**
 * The current account's config dir, so the checks ask about the account new
 * tabs actually use (a CLI's MCP registrations and sign-in live in it).
 */
function accountEnvFor(cli: 'claude' | 'codex'): { name: string; dir: string } | undefined {
  const dir = resolveAccountDir(cli, currentAccountFor(cli))
  return dir ? { name: cli === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME', dir } : undefined
}

function firstLine(r: CliResult): string | undefined {
  const line = `${r.stdout}\n${r.stderr}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  return line ? line.slice(0, 80) : undefined
}

// ---- environment ---------------------------------------------------------------------

const NODE_INSTALL = 'winget install -e --id OpenJS.NodeJS.LTS'

/**
 * An official `irm <url> | iex` installer, runnable from whichever shell the
 * Shell tab turned out to be (pwsh, Windows PowerShell or cmd). Piping into
 * iex is not blocked by the execution policy, but wrapping it in its own
 * powershell.exe keeps it working when the tab fell back to cmd.
 */
function psInstaller(url: string): string {
  return `powershell -NoProfile -ExecutionPolicy Bypass -Command "irm ${url} | iex"`
}

/**
 * Official install commands (typed into a visible shell tab by the wizard).
 *
 * npm is called as `npm.cmd`, never bare `npm`: in PowerShell a bare `npm`
 * resolves to npm.ps1, which a fresh Windows (execution policy Restricted)
 * refuses with "running scripts is disabled on this system" — the install
 * error users hit. npm.cmd is not a script as far as PowerShell is concerned.
 * Claude Code and agy use their vendors' native installers (no Node needed);
 * both URLs checked to serve the script (antigravity.google/install.ps1,
 * without /cli/, is a 404).
 */
export const INSTALL: Record<SetupToolId, { install?: string; installHint?: string }> = {
  node: { install: NODE_INSTALL },
  npm: { install: NODE_INSTALL, installHint: 'npm 隨 Node.js 一起安裝' },
  git: { install: 'winget install -e --id Git.Git' },
  winget: { installHint: '從 Microsoft Store 安裝或更新「應用程式安裝程式」（App Installer）' },
  claude: { install: psInstaller('https://claude.ai/install.ps1'), installHint: '官方安裝程式，不需要 Node.js' },
  codex: { install: 'npm.cmd install -g @openai/codex', installHint: '需要先裝 Node.js；也可以 winget install OpenAI.Codex' },
  copilot: { install: 'npm.cmd install -g @github/copilot', installHint: '需要先裝 Node.js' },
  antigravity: {
    install: psInstaller('https://antigravity.google/cli/install.ps1'),
    installHint: '官方安裝程式（指令是 agy），不需要 Node.js'
  }
}

const LABELS: Record<SetupToolId, string> = {
  node: 'Node.js',
  npm: 'npm',
  git: 'Git',
  winget: 'winget',
  claude: 'Claude Code',
  codex: 'Codex',
  copilot: 'Copilot',
  antigravity: 'Antigravity（agy）'
}

const VERSION_TIMEOUT_MS = 10_000

/** Which base tools and AI CLIs are installed, with versions and install commands for the rest. */
export async function checkEnvironment(): Promise<SetupEnvReport> {
  const base = (['node', 'npm', 'git', 'winget'] as const).map(async (id): Promise<SetupToolStatus> => {
    const bin = which(id)
    const r = bin ? await execCli(bin, ['--version'], { timeoutMs: VERSION_TIMEOUT_MS }) : null
    return {
      id,
      label: LABELS[id],
      kind: 'base',
      available: !!bin,
      ...(bin ? { command: bin, runtime: 'windows' as const } : {}),
      ...(r && r.code === 0 ? { version: firstLine(r) } : {}),
      ...INSTALL[id]
    }
  })
  const targets = await cliTargets()
  const metas = listProviders()
  const clis = AI_CLIS.map(async (id): Promise<SetupToolStatus> => {
    const t = targets[id]
    const r = t ? await runCli(t, ['--version'], { timeoutMs: VERSION_TIMEOUT_MS }) : null
    return {
      id,
      label: LABELS[id],
      kind: 'cli',
      available: !!t,
      command: metas.find((m) => m.id === id)?.command,
      runtime: t?.runtime,
      ...(r && r.code === 0 ? { version: firstLine(r) } : {}),
      ...INSTALL[id]
    }
  })
  const tools = await Promise.all([...base, ...clis])
  log.info(`setup: environment ${tools.map((t) => `${t.id}=${t.available ? (t.version ?? 'yes') : 'no'}`).join(' ')}`)
  return { tools, checkedAt: Date.now() }
}

// ---- sign-in --------------------------------------------------------------------------

/**
 * `claude auth status`: JSON with `loggedIn` on current versions; older ones
 * print prose. Anything unrecognised (an old CLI without the subcommand) is
 * 'unknown', not "signed out".
 */
export function parseClaudeAuth(r: CliResult): SetupAuthState {
  const text = `${r.stdout}\n${r.stderr}`
  if (/"loggedIn"\s*:\s*true/.test(text)) return 'ok'
  if (/"loggedIn"\s*:\s*false/.test(text)) return 'needsLogin'
  if (/not logged in|please run \/login|log ?in required|invalid api key/i.test(text)) return 'needsLogin'
  if (r.code === 0 && /logged in/i.test(text)) return 'ok'
  return 'unknown'
}

/** `codex login status`: "Logged in using …" (exit 0) or "Not logged in" (exit 1). */
export function parseCodexLogin(r: CliResult): SetupAuthState {
  const text = `${r.stdout}\n${r.stderr}`
  if (/not logged in/i.test(text)) return 'needsLogin'
  if (r.code === 0 && /logged in/i.test(text)) return 'ok'
  return 'unknown'
}

const AUTH_TIMEOUT_MS = 8000

/**
 * Whether Claude and Codex are signed in (for the current account). Copilot
 * and agy have no status command, so they stay 'unknown'.
 */
export async function checkAuthStatus(): Promise<SetupAuthReport> {
  const targets = await cliTargets()
  const claude = targets.claude
    ? runCli(targets.claude, ['auth', 'status'], { timeoutMs: AUTH_TIMEOUT_MS, accountEnv: accountEnvFor('claude') }).then(
        parseClaudeAuth
      )
    : Promise.resolve<SetupAuthState>('unknown')
  const codex = targets.codex
    ? runCli(targets.codex, ['login', 'status'], { timeoutMs: AUTH_TIMEOUT_MS, accountEnv: accountEnvFor('codex') }).then(
        parseCodexLogin
      )
    : Promise.resolve<SetupAuthState>('unknown')
  const [c, x] = await Promise.all([claude, codex])
  return { claude: c, codex: x, copilot: 'unknown', antigravity: 'unknown' }
}

const ACCOUNT_AUTH_TIMEOUT_MS = 5000
const ACCOUNT_AUTH_TTL_MS = 60_000
const accountAuthCache = new Map<string, { at: number; state: Promise<SetupAuthState> }>()

/**
 * Whether one Claude or Codex account (its CLAUDE_CONFIG_DIR / CODEX_HOME;
 * none = the CLI's default) is signed in — for the bridge's account list, so
 * an AI can see which account needs a /login before it opens a tab there.
 * Cached a minute per account: an AI may list accounts often, and every
 * check spawns the CLI. Never throws; a missing CLI or a timeout is 'unknown'.
 */
export function checkAccountAuth(provider: 'claude' | 'codex', configDir?: string): Promise<SetupAuthState> {
  const key = `${provider}:${configDir ?? ''}`
  const hit = accountAuthCache.get(key)
  if (hit && Date.now() - hit.at < ACCOUNT_AUTH_TTL_MS) return hit.state
  const state = (async (): Promise<SetupAuthState> => {
    try {
      const t = (await cliTargets())[provider]
      if (!t) return 'unknown'
      const accountEnv = configDir ? { name: provider === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME', dir: configDir } : undefined
      const r = await runCli(t, provider === 'claude' ? ['auth', 'status'] : ['login', 'status'], {
        timeoutMs: ACCOUNT_AUTH_TIMEOUT_MS,
        accountEnv
      })
      if (r.timedOut) return 'unknown'
      return provider === 'claude' ? parseClaudeAuth(r) : parseCodexLogin(r)
    } catch (e) {
      log.warn(`account auth check (${key}) failed: ${describeError(e)}`)
      return 'unknown'
    }
  })()
  accountAuthCache.set(key, { at: Date.now(), state })
  return state
}

// ---- MCP ------------------------------------------------------------------------------

export interface McpLaunch {
  /** baguette's own exe, run as plain Node (ELECTRON_RUN_AS_NODE). */
  exe: string
  /** out/main/mcp.js (asar-unpacked). */
  script: string
  /** agent-bridge.json, the server's one argument. */
  bridgeFile: string
}

/** A `baguette` entry in `<cli> mcp list` output (claude: "baguette: …", codex: a table row). */
export function mcpListHasBaguette(text: string): boolean {
  return /^\s*[-*•]?\s*baguette\b/im.test(text)
}

/** `mcp add` argv for each CLI (after the binary). Never a joined string. */
export function mcpAddArgs(cli: McpCli, m: McpLaunch): string[] {
  switch (cli) {
    case 'claude':
      return ['mcp', 'add', 'baguette', '-s', 'user', '-e', 'ELECTRON_RUN_AS_NODE=1', '--', m.exe, m.script, m.bridgeFile]
    case 'codex':
      return ['mcp', 'add', 'baguette', '--env', 'ELECTRON_RUN_AS_NODE=1', '--', m.exe, m.script, m.bridgeFile]
    case 'antigravity':
      return ['mcp', 'add', '--env', 'ELECTRON_RUN_AS_NODE=1', 'baguette', m.exe, m.script, m.bridgeFile]
  }
}

/** Dropping an old registration first lets 註冊 also repair one pointing at a moved exe. */
export function mcpRemoveArgs(cli: McpCli): string[] {
  return cli === 'claude' ? ['mcp', 'remove', 'baguette', '-s', 'user'] : ['mcp', 'remove', 'baguette']
}

const MCP_TIMEOUT_MS = 30_000

function mcpAccountEnv(cli: McpCli): { name: string; dir: string } | undefined {
  return cli === 'antigravity' ? undefined : accountEnvFor(cli)
}

/**
 * Whether each CLI has baguette registered. `claude mcp list` health-checks
 * every server, so it gets a long timeout. A list that fails to run counts
 * as 'missing' (registering is the way to fix it either way).
 */
export async function checkMcpStatus(): Promise<SetupMcpReport> {
  const targets = await cliTargets()
  const entries = await Promise.all(
    MCP_CLIS.map(async (cli) => {
      const t = targets[cli]
      if (!t) return [cli, 'unavailable'] as const
      const r = await runCli(t, ['mcp', 'list'], { timeoutMs: MCP_TIMEOUT_MS, accountEnv: mcpAccountEnv(cli) })
      return [cli, mcpListHasBaguette(`${r.stdout}\n${r.stderr}`) ? 'registered' : 'missing'] as const
    })
  )
  return Object.fromEntries(entries) as SetupMcpReport
}

/**
 * Register baguette's MCP server with `cli` through its own `mcp add`. A
 * WSL install is refused: from inside the distro the server would have to
 * start baguette.exe over interop with ELECTRON_RUN_AS_NODE carried across
 * (WSLENV), which nothing here sets up or has verified.
 */
export async function registerMcp(cli: unknown, m: McpLaunch): Promise<SetupMcpReport> {
  if (!isMcpCli(cli)) throw new Error('不支援的 CLI')
  const t = (await cliTargets())[cli]
  if (!t) throw new Error(`${LABELS[cli]} 尚未安裝`)
  if (t.runtime === 'wsl') throw new Error(`${LABELS[cli]} 是 WSL 版，請在 WSL 裡手動註冊 MCP（見 內網裝置 → MCP）`)
  const accountEnv = mcpAccountEnv(cli)
  await runCli(t, mcpRemoveArgs(cli), { timeoutMs: MCP_TIMEOUT_MS, accountEnv })
  const r = await runCli(t, mcpAddArgs(cli, m), { timeoutMs: MCP_TIMEOUT_MS, accountEnv })
  if (r.code !== 0) {
    const why = (r.stderr || r.stdout || r.error || (r.timedOut ? '逾時' : `exit ${r.code}`)).trim().slice(0, 400)
    log.warn(`setup: mcp add for ${cli} failed: ${why}`)
    throw new Error(`${LABELS[cli]} 註冊失敗：${why}`)
  }
  log.info(`setup: registered baguette MCP with ${cli}`)
  return checkMcpStatus()
}
