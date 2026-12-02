import type { AgyRemoteStatus, ProviderMeta } from '../shared/types'
import { listProviders, warmProviderCache } from './providers'
import { checkMcpStatus, execCli, registerMcp, type CliResult, type McpLaunch } from './setup'
import { getSettings, updateSettings } from './settings'
import { log } from './log'

// Official Antigravity remote-control relay (`agy remote-control status|start|stop`).
// Bridges this PC's baguette MCP server through Google's Antigravity relay so
// antigravity.google.com can drive baguette remotely without port forwarding.

export const AGY_REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/
export const AGY_DASHBOARD_URL = 'https://antigravity.google.com'

const RUNNING_RE = /(?:daemon\s+status|status)\s*:\s*(running|active|connected|started|online)\b/i
const NOT_RUNNING_RE = /(?:daemon\s+status|status)\s*:\s*(?:not\s+registered|not\s+running|stopped|inactive|offline|disconnected)\b/i
const INSTANCE_NAME_RE = /(?:instance\s+name|hostname)\s*:\s*(.+)/i
const UNASSIGNED_NAME_RE = /^(?:not\s+assigned|\(none\)|none|n\/a|-)\b/i

/**
 * Parse `agy remote-control status` output.
 * Observed idle output on Windows exits 0 with:
 *   Daemon status: not registered
 *   Instance name: not assigned yet; the daemon generates one on its first start.
 * Never assume `code === 0` implies running.
 */
export function parseAgyRemoteStatus(
  stdout: string,
  stderr: string,
  _code: number | null
): { running: boolean; instanceName?: string } {
  const combined = `${stdout}\n${stderr}`
  const running = RUNNING_RE.test(combined) && !NOT_RUNNING_RE.test(combined)
  const nameMatch = INSTANCE_NAME_RE.exec(combined)
  let instanceName: string | undefined
  if (nameMatch) {
    const raw = nameMatch[1].trim()
    if (raw && !UNASSIGNED_NAME_RE.test(raw)) {
      instanceName = raw.split(/\s+/)[0]
    }
  }
  return { running, ...(instanceName ? { instanceName } : {}) }
}

export interface AgyRemoteDeps {
  findAgy?: () => Promise<ProviderMeta | undefined>
  execCli?: (bin: string, args: string[], opts?: { timeoutMs?: number }) => Promise<CliResult>
  isMcpRegistered?: () => Promise<boolean>
  isBridgeEnabled?: () => boolean
  ensureBridge?: () => void
  ensureMcp?: () => Promise<void>
}

async function defaultFindAgy(): Promise<ProviderMeta | undefined> {
  await warmProviderCache()
  return listProviders().find((p) => p.id === 'antigravity')
}

async function runAgyArgs(
  meta: ProviderMeta,
  args: string[],
  timeoutMs: number,
  run: (bin: string, args: string[], opts?: { timeoutMs?: number }) => Promise<CliResult>
): Promise<CliResult> {
  if (meta.runtime === 'wsl') {
    const wslBin = meta.command || 'wsl.exe'
    return run(wslBin, ['--', 'agy', ...args], { timeoutMs })
  }
  const bin = meta.windowsCommand || meta.command
  if (!bin) {
    return { code: null, stdout: '', stderr: '找不到 agy CLI', timedOut: false, error: '找不到 agy CLI' }
  }
  return run(bin, args, { timeoutMs })
}

export async function getAgyRemoteStatus(deps: AgyRemoteDeps = {}): Promise<AgyRemoteStatus> {
  const findAgy = deps.findAgy ?? defaultFindAgy
  const run = deps.execCli ?? execCli
  const isMcpRegistered = deps.isMcpRegistered ?? (async () => (await checkMcpStatus()).antigravity === 'registered')
  const isBridgeEnabled = deps.isBridgeEnabled ?? (() => getSettings().agentBridge === true)

  const [meta, mcpRegistered] = await Promise.all([findAgy(), isMcpRegistered()])
  const bridgeEnabled = isBridgeEnabled()

  if (!meta?.available) {
    return {
      agyAvailable: false,
      running: false,
      rawOutput: meta?.hint || '未偵測到 agy CLI',
      mcpRegistered,
      bridgeEnabled,
      dashboardUrl: AGY_DASHBOARD_URL
    }
  }

  const res = await runAgyArgs(meta, ['remote-control', 'status'], 5_000, run)
  const rawOutput = [res.stdout.trim(), res.stderr.trim(), res.error?.trim()].filter(Boolean).join('\n')
  const parsed = parseAgyRemoteStatus(res.stdout, res.stderr, res.code)

  return {
    agyAvailable: true,
    running: parsed.running,
    ...(parsed.instanceName ? { instanceName: parsed.instanceName } : {}),
    rawOutput,
    mcpRegistered,
    bridgeEnabled,
    dashboardUrl: AGY_DASHBOARD_URL
  }
}

export async function startAgyRemote(
  opts: { name?: string; sessionScoped?: boolean } = {},
  deps: AgyRemoteDeps & { mcpLaunch?: () => McpLaunch; syncBridge?: () => void; pushSettings?: () => void } = {}
): Promise<AgyRemoteStatus> {
  const name = typeof opts.name === 'string' ? opts.name.trim() : ''
  if (name && !AGY_REMOTE_NAME_RE.test(name)) {
    throw new Error('節點名稱僅允許英數字與 . _ -，最多 48 字元且須以英數字開頭')
  }

  const findAgy = deps.findAgy ?? defaultFindAgy
  const run = deps.execCli ?? execCli

  const meta = await findAgy()
  if (!meta?.available) {
    throw new Error('找不到 agy CLI，請先安裝 Antigravity CLI')
  }

  if (deps.ensureBridge) {
    deps.ensureBridge()
  } else if (!getSettings().agentBridge) {
    updateSettings({ agentBridge: true })
    deps.syncBridge?.()
    deps.pushSettings?.()
  }

  if (deps.ensureMcp) {
    await deps.ensureMcp()
  } else if (deps.mcpLaunch) {
    const status = await checkMcpStatus()
    if (status.antigravity !== 'registered') {
      await registerMcp('antigravity', deps.mcpLaunch())
    }
  }

  const args = ['remote-control', 'start']
  if (name) args.push('--name', name)
  if (opts.sessionScoped) args.push('--session')

  log.info(`agy-remote: starting (${args.join(' ')})`)
  const res = await runAgyArgs(meta, args, 15_000, run)
  if (res.code !== 0) {
    const msg = [res.stderr.trim(), res.stdout.trim(), res.error?.trim()].filter(Boolean).join(' ')
    throw new Error(msg || `agy remote-control start 失敗（exit ${String(res.code)}）`)
  }

  return getAgyRemoteStatus(deps)
}

export async function stopAgyRemote(deps: AgyRemoteDeps = {}): Promise<AgyRemoteStatus> {
  const findAgy = deps.findAgy ?? defaultFindAgy
  const run = deps.execCli ?? execCli

  const meta = await findAgy()
  if (!meta?.available) {
    throw new Error('找不到 agy CLI，請先安裝 Antigravity CLI')
  }

  log.info('agy-remote: stopping')
  const res = await runAgyArgs(meta, ['remote-control', 'stop'], 15_000, run)
  if (res.code !== 0) {
    const msg = [res.stderr.trim(), res.stdout.trim(), res.error?.trim()].filter(Boolean).join(' ')
    throw new Error(msg || `agy remote-control stop 失敗（exit ${String(res.code)}）`)
  }

  return getAgyRemoteStatus(deps)
}
