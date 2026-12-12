// Shared types used by both the main and renderer processes.

export type Provider = 'claude' | 'codex' | 'copilot' | 'antigravity' | 'shell'

export const PROVIDERS: Provider[] = ['claude', 'codex', 'copilot', 'antigravity', 'shell']

/** Where a session's process runs: a native Windows install, or inside WSL. */
export type Runtime = 'windows' | 'wsl'

/**
 * Which install a provider uses when it can run both ways.
 * - `auto`    Windows if installed there, else WSL (the default)
 * - `windows` Windows only — unavailable if there is no Windows install
 * - `wsl`     WSL only — unavailable if WSL doesn't have it
 */
export type RuntimePref = 'auto' | 'windows' | 'wsl'

export function isRuntimePref(v: unknown): v is RuntimePref {
  return v === 'auto' || v === 'windows' || v === 'wsl'
}

export type SessionStatus = 'starting' | 'running' | 'exited' | 'error'

/**
 * How a new session should hook into the underlying CLI's own conversation
 * history. Only claude/codex honor this; other providers ignore it.
 * - `new`      全新對話（Claude 會自動指派一個固定 --session-id）
 * - `continue` 續聊這個 cwd 最近一次的對話
 * - `pick`     開 CLI 內建的存檔挑選器（claude --resume / codex resume）
 * - `resume`   精準續聊指定 id（App 還原分頁時使用；僅 Claude 可靠）
 */
export type SessionLaunch =
  | { kind: 'new' }
  | { kind: 'continue' }
  | { kind: 'pick' }
  | { kind: 'resume'; sessionId: string }

/** main → renderer: open a tab on behalf of the agent bridge (see main/agent-bridge.ts). */
export interface BridgeOpenTabRequest {
  reqId: string
  provider: Provider
  name?: string
  cwd?: string
  accountId?: string
  /**
   * Sidebar group to file the tab under (null = 未分組). Absent = whatever
   * group the user has selected, so an AI's tabs land where the user is.
   */
  groupId?: string | null
  /** Model to start the CLI with (`--model`), already validated by main. */
  model?: string
  readOnly: boolean
  /** Switch to the new tab (the point is usually to watch it). */
  focus: boolean
}

/** Model names a CLI's `--model` gets: what every provider's ids look like, nothing flag- or shell-shaped. */
export const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,119}$/

export interface CreateSessionOptions {
  provider: Provider
  cwd?: string
  cols?: number
  rows?: number
  /**
   * Claude account to bind this session to. Omit to use the current account.
   * Pass 'default' to force the built-in `~/.claude` account.
   */
  accountId?: string
  /** Resolved by the main process; injected as CLAUDE_CONFIG_DIR for claude. */
  claudeConfigDir?: string
  /** Resolved by the main process; injected as CODEX_HOME / COPILOT_HOME for those CLIs. */
  accountDir?: string
  /** Explicit command override; main-filled only, never accepted from the renderer. */
  command?: string
  commandArgs?: string[]
  /** How to hook into the CLI's conversation history. Defaults to `{kind:'new'}`. */
  launch?: SessionLaunch
  /**
   * Start the CLI unable to change anything (plan mode / read-only sandbox).
   * Set for tabs opened by another agent through the agent bridge.
   */
  readOnly?: boolean
  /**
   * Start the CLI with its "approve everything" switch (settings.autoApprove).
   * Main-filled from settings, never taken from the renderer; ignored when
   * readOnly is set.
   */
  autoApprove?: boolean
  /** `--model <model>` for claude / codex / agy; validated against MODEL_NAME_RE. */
  model?: string
  /**
   * Login flow only: scan early output for a Claude login URL and open it
   * directly via Electron's shell.openExternal instead of relying on the
   * CLI's own browser-launch, which is unreliable inside this app's pty.
   */
  autoOpenLoginUrl?: boolean
}

/** Emitted once when a login URL is detected in a session started with `autoOpenLoginUrl`. */
export interface LoginUrlEvent {
  id: string
  url: string
}

/**
 * Providers that support switching between named accounts, and the env var
 * each CLI reads its config + credentials directory from. CODEX_HOME verified
 * against codex-cli 0.163.0: pointed at an empty folder, `codex login status`
 * says "Not logged in" while the default dir is logged in. COPILOT_HOME
 * verified against Copilot CLI 1.0.103 in WSL: config.json, logs and
 * session-state all land in it and ~/.copilot is never created (whether the
 * sign-in follows it was not testable — that copilot had never signed in). Antigravity (`agy`)
 * is deliberately absent. Verified: it keys its config off USERPROFILE
 * (`~/.gemini`), but its sign-in is one fixed Windows Credential Manager entry
 * (`gemini:antigravity`) — run with an empty USERPROFILE it is still signed
 * in — so a per-account folder would not change which account it uses.
 */
export const ACCOUNT_PROVIDERS = ['claude', 'codex', 'copilot', 'antigravity'] as const
export type AccountProvider = (typeof ACCOUNT_PROVIDERS)[number]

export const ACCOUNT_DIR_ENV: Partial<Record<AccountProvider, string>> = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
  copilot: 'COPILOT_HOME'
}

export function isAccountProvider(p: unknown): p is AccountProvider {
  return (ACCOUNT_PROVIDERS as readonly unknown[]).includes(p)
}

/** A named account of one CLI = an isolated config dir (config + credentials). */
export interface Account {
  id: string
  label: string
  /** Which CLI this account belongs to. Accounts saved before this field existed are Claude's. */
  provider: AccountProvider
  /** Absolute path handed to the CLI through ACCOUNT_DIR_ENV[provider]. */
  configDir: string
}

export interface AppSettings {
  /** Default working directory for new sessions. */
  defaultCwd: string
  /** Extra accounts of every CLI (each CLI's own default dir is implicit). */
  accounts: Account[]
  /** Currently selected Claude account id, or null for the built-in default. */
  currentAccountId: string | null
  /**
   * Currently selected account for the other CLIs in ACCOUNT_PROVIDERS;
   * missing/null = that CLI's default config dir. (Claude keeps using
   * currentAccountId, which groups and older settings files already rely on.)
   */
  currentAccounts: Partial<Record<AccountProvider, string | null>>
  /** Named sidebar groups for organizing sessions (names persist; sessions don't). */
  groups: SessionGroup[]
  /** Reopen the previous session tabs (auto-continue each) on app launch. */
  restoreTabs: boolean
  /**
   * Closing the window hides it to the system tray instead of quitting, so
   * every CLI session keeps running. Quit from the tray menu.
   */
  closeToTray: boolean
  /** Show a Windows notification when a background session needs attention. */
  notifyOnAttention: boolean
  /**
   * Run the local agent bridge (agent-bridge.ts): lets an AI open another CLI
   * as a visible (by default read-only) tab and talk to it while the user
   * watches, and manage every tab, group and account.
   */
  agentBridge: boolean
  /** xterm font size in px, shared by every terminal. */
  terminalFontSize: number
  /** Custom monospace font family for terminals (empty = built-in stack). */
  terminalFontFamily?: string
  /** Terminal color preset. */
  terminalTheme?: TerminalTheme
  /** Optional local image path rendered behind the terminal. */
  backgroundImage?: string
  /** Background image opacity (0.05..0.8). */
  backgroundOpacity?: number
  /** Background image blur in px (0..24). */
  backgroundBlur?: number
  /** Check GitHub Releases shortly after launch and every few hours after that. */
  checkUpdatesOnLaunch: boolean
  /** Windows-vs-WSL choice per provider; missing = 'auto'. */
  runtimePrefs: Partial<Record<Provider, RuntimePref>>
  /**
   * Per provider: start its tabs with every permission request approved
   * (see AUTO_APPROVE_PROVIDERS). Read-only agent-bridge tabs are never affected.
   */
  autoApprove: Partial<Record<Provider, boolean>>
  /** LAN control (main/lan.ts): listen for paired PCs and find others. */
  lanEnabled: boolean
  /** How this PC is shown to the others; empty = the computer name. */
  lanDeviceName: string
  /**
   * The LAN interface (an IPv4 address of this PC) that 內網裝置 and
   * baguette-link listen on; '' = pick a private address automatically
   * (net-iface.ts). Never 0.0.0.0.
   */
  lanInterface: string
  /** baguette-link server (main/link-server.ts): nodes' Claude Code reach chosen tabs over MCP. */
  linkEnabled: boolean
  /**
   * The setup wizard has been finished or skipped. False only on a fresh
   * install; a settings file written before this field existed counts as
   * done, so existing users aren't interrupted by it.
   */
  setupCompleted: boolean
  /** Sidebar width in px, SIDEBAR_WIDTH_MIN..MAX. */
  sidebarWidth: number
  /** Sidebar hidden (Ctrl+B / the top bar's toggle). */
  sidebarCollapsed: boolean
}

export const SIDEBAR_WIDTH_MIN = 180
export const SIDEBAR_WIDTH_MAX = 420
export const SIDEBAR_WIDTH_DEFAULT = 240

// ---- Setup wizard (main/setup.ts) ----------------------------------------------

export type SetupToolId = 'node' | 'npm' | 'git' | 'winget' | 'claude' | 'codex' | 'copilot' | 'antigravity'

export interface SetupToolStatus {
  id: SetupToolId
  label: string
  /** Base tooling the CLIs are installed with, or an AI CLI itself. */
  kind: 'base' | 'cli'
  available: boolean
  /** First line of `--version`, when it answered. */
  version?: string
  /** What runs: a path, or wsl.exe for a WSL install. */
  command?: string
  runtime?: Runtime
  /** Official install command to type into a shell tab, when there is one. */
  install?: string
  /** What to do instead when there is no command (or as a caveat). */
  installHint?: string
}

export interface SetupEnvReport {
  tools: SetupToolStatus[]
  checkedAt: number
}

export type SetupAuthState = 'ok' | 'needsLogin' | 'unknown'
export type SetupAuthReport = Record<'claude' | 'codex' | 'copilot' | 'antigravity', SetupAuthState>

/** CLIs the MCP server (mcp.ts) can be registered with by the wizard. */
export const MCP_CLIS = ['claude', 'codex', 'antigravity'] as const
export type McpCli = (typeof MCP_CLIS)[number]
export type McpState = 'registered' | 'missing' | 'unavailable'
export type SetupMcpReport = Record<McpCli, McpState>

export function isMcpCli(v: unknown): v is McpCli {
  return (MCP_CLIS as readonly unknown[]).includes(v)
}

/** Providers whose CLI has a switch to approve every permission request. */
export const AUTO_APPROVE_PROVIDERS: Provider[] = ['antigravity']

/** A baguette on the LAN: paired, or just heard announcing itself. */
export interface LanDevice {
  id: string
  name: string
  address?: string
  port?: number
  paired: boolean
  online: boolean
  /** Paired only: this PC lets it open writable tabs here. */
  allowWrite?: boolean
  /** Paired only: this PC lets it run PowerShell here directly. */
  allowShell?: boolean
  version?: string
  /** Paired only: what each side ticked for syncing (main/lan-sync.ts). */
  sync?: Record<SyncCategory, { mine: boolean; theirs: boolean }>
  /** Paired only: the latest sync run's progress. */
  syncProgress?: LanSyncProgress
}

/** 知識庫 and Hook 庫 were removed, so only Skills sync now. */
export type SyncCategory = 'skills'
export const SYNC_CATEGORIES: SyncCategory[] = ['skills']

export interface LanSyncProgress {
  category: SyncCategory
  phase: 'scan' | 'transfer' | 'done' | 'error'
  done: number
  total: number
  error?: string
  at: number
}

export interface LanStatus {
  running: boolean
  deviceId: string
  deviceName: string
  port?: number
  /** This PC's IPv4 addresses, for typing in on the other side. */
  addresses: string[]
  /** The code shown while this PC accepts pairing. */
  pairing: { code: string; expiresAt: number } | null
  error?: string
}

export interface LanState {
  status: LanStatus
  devices: LanDevice[]
}

// ---- baguette-link (main/link-*.ts, docs/link-protocol.md) ----

export interface LinkInterface {
  name: string
  address: string
  netmask: string
  cidr: string
}

export interface LinkPairRequest {
  id: string
  deviceName: string
  clientFp: string
  ip: string
  /** Shown while the device has yet to enter it; '' afterwards. */
  code: string
  state: 'code' | 'awaiting_approval' | 'approved' | 'denied' | 'locked' | 'expired' | 'collected'
  attempts: number
  expiresAt: number
  approveBy?: number
}

export interface LinkDeviceView {
  id: string
  name: string
  /** Short client-certificate fingerprint. */
  fingerprint: string
  pairedAt: number
  lastSeen: number
  lastIp: string
  /** Account keys (`claude:personal`, `codex:default`) this device may use. */
  allowed: string[]
}

export interface LinkAccountOption {
  key: string
  provider: string
  label: string
  /** On the hard exclusion lists in main/link-policy.ts: shown, never selectable. */
  locked: boolean
}

export interface LinkServerStatusView {
  running: boolean
  address?: string
  port?: number
  fingerprint: string
  connections: number
  recent: { at: number; device: string; tool: string; status: string }[]
  error?: string
}

export interface LinkState {
  enabled: boolean
  status: LinkServerStatusView
  interfaces: LinkInterface[]
  /** settings.lanInterface ('' = auto). */
  configured: string
  requests: LinkPairRequest[]
  devices: LinkDeviceView[]
  accounts: LinkAccountOption[]
}

/** How an AI CLI launches the MCP server (main/mcp.ts) with this baguette's own exe. */
export interface McpInfo {
  exe: string
  script: string
  bridgeFile: string
  /** The MCP server talks to the local agent bridge, so it needs to be on. */
  bridgeOn: boolean
}

/** A bridge tab on a paired PC, as its bridge describes it (agent-bridge.ts describe()). */
export interface LanRemoteTab {
  id: string
  provider: Provider
  name: string
  status: string
  readOnly: boolean
  exited: boolean
  screen?: string
}

/** Outcome of asking GitHub Releases for a newer build — see main/updater.ts. */
export interface UpdateCheckResult {
  currentVersion: string
  /** Version of the newest release installer if it is greater than currentVersion, else null. */
  latestVersion: string | null
  /** Download URL of that installer, when there is one. */
  url: string | null
  /** Asset name of that installer (`baguette-Setup-<ver>.exe`). */
  fileName: string | null
  /** Size GitHub lists for the asset, checked against the download. */
  size: number | null
  /** base64 sha512 from the release's latest.yml, for verifying the download. */
  sha512: string | null
  /** The Release page, for a "see what's new" link. */
  releaseUrl: string
  checkedAt: number
  /** Why the check could not complete (offline, rate-limited, no release yet...). */
  error?: string
}

export const TERMINAL_FONT_SIZE_MIN = 8
export const TERMINAL_FONT_SIZE_MAX = 32
export const TERMINAL_FONT_SIZE_DEFAULT = 13

export const TERMINAL_THEMES = ['github-dark', 'tokyo-night', 'nord', 'pure-black'] as const
export type TerminalTheme = (typeof TERMINAL_THEMES)[number]
export function isTerminalTheme(v: unknown): v is TerminalTheme {
  return (TERMINAL_THEMES as readonly unknown[]).includes(v)
}
export const BACKGROUND_OPACITY_MIN = 0.05
export const BACKGROUND_OPACITY_MAX = 0.8
export const BACKGROUND_OPACITY_DEFAULT = 0.25
export const BACKGROUND_BLUR_MIN = 0
export const BACKGROUND_BLUR_MAX = 24
export const BACKGROUND_BLUR_DEFAULT = 0

/**
 * Why a session is flagged as needing the user.
 * - `idle`: it produced output continuously for a while and then went quiet —
 *   a CLI that finished a turn, or stopped at a prompt (e.g. a permission ask).
 * - `bell`: the process rang the terminal bell (BEL) explicitly.
 * - `login`: a Claude tab printed that it needs to be signed in again.
 */
export type AttentionReason = 'idle' | 'bell' | 'login'

export interface SessionAttentionEvent {
  id: string
  reason: AttentionReason
}

/** Emitted on transitions only: true when output starts flowing, false when it stops. */
export interface SessionBusyEvent {
  id: string
  busy: boolean
}

/** Where the app keeps its files, surfaced in 設定 so they can be found. */
export interface AppPaths {
  userData: string
  logsDir: string
  logFile: string
  /** package.json version of the running build. */
  version: string
  /** Windows OS build number (e.g. 19045 / 22631), for xterm ConPTY heuristics. */
  windowsBuild?: number
}

/**
 * Whether the app starts with Windows, as the OS currently has it.
 *
 * `supported` is false for an unpackaged (dev) build, where registering
 * `process.execPath` would point the startup entry at electron.exe in
 * node_modules rather than at the installed app.
 */
export interface LaunchAtLoginState {
  supported: boolean
  enabled: boolean
}

/** A named sidebar group (folder) that sessions can be filed under. */
export interface SessionGroup {
  id: string
  name: string
  /**
   * Claude account this group is bound to. Every Claude session created while
   * this group is selected uses this account, regardless of whichever account
   * is globally "current" — so a "personal" group can never accidentally spin
   * up a session under the "work" account. 'default' = the built-in `~/.claude`
   * account. Groups created before this field existed fall back to 'default'.
   */
  accountId: string
}

export interface SessionInfo {
  id: string
  provider: Provider
  cwd: string
  status: SessionStatus
  /** Human readable note, e.g. why a provider CLI was not found. */
  message?: string
  /**
   * For claude sessions: the UUID the main process assigned via `--session-id`
   * (kind:'new') or reused via `--resume` (kind:'resume'). The renderer stores
   * this so the exact conversation can be restored later. Undefined for codex
   * (no id-assignment flag) and non-agent providers.
   */
  claudeSessionId?: string
  /**
   * Claude only: the CLI printed that its sign-in no longer works. Cleared
   * when it prints a successful login, or when the app restarts the tab after
   * another tab's login refreshed the account's credentials file.
   */
  authState?: 'needsLogin'
  /**
   * Started read-only (an agent-bridge tab). Never written to the restore
   * snapshot: reopened on the next launch it would come back as an ordinary,
   * writable tab that no bridge caller controls.
   */
  readOnly?: boolean
  /** The model the CLI was started with, when one was asked for. */
  model?: string
  /** The account the tab runs under (an Account.id); absent = the CLI's default. */
  accountId?: string
}

/** Tabs the app restarted because another tab's login refreshed their account. */
export interface SessionAuthRestartEvent {
  ids: string[]
}

/**
 * One reopenable tab, persisted to sessions.json. Restoring re-spawns a fresh
 * pty that resumes the CLI's conversation — no pty/scrollback state is saved.
 */
export interface PersistedTab {
  provider: Provider
  cwd: string
  /** Sidebar group this tab belonged to (null = 未分組). */
  groupId: string | null
  /** User-set custom tab name, if any. */
  name?: string
  /** Claude account binding, so restore reuses the same identity. */
  accountId?: string
  /** Claude only: exact conversation id to `--resume`; absent → `--continue`. */
  claudeSessionId?: string
  /** Model the tab was started with or switched to, so restore keeps it. */
  model?: string
}

/** Snapshot of all open tabs, persisted across app restarts. */
export interface SessionSnapshot {
  tabs: PersistedTab[]
  /** Index into `tabs` of the tab that was active. */
  activeIndex: number
}

export interface SessionExportResult {
  canceled: boolean
  filePath?: string
  tabCount?: number
  groupCount?: number
  transcriptCount?: number
  skippedTranscripts?: number
}

export interface SessionImportOptions {
  /** When true (default), missing working directories fall back to settings.defaultCwd. */
  remapMissingCwd?: boolean
  /** 'merge' keeps existing snapshot tabs and appends imported ones; 'replace' replaces them. */
  mode?: 'merge' | 'replace'
}

export interface SessionImportResult {
  canceled: boolean
  filePath?: string
  importedTabs?: number
  importedGroups?: number
  importedTranscripts?: number
  remappedCwds?: number
  /** Newly imported tabs (with remapped cwd/groupId), ready to open immediately. */
  tabs?: PersistedTab[]
}

export interface ProviderMeta {
  id: Provider
  label: string
  /** Whether a new session can start under the current runtime preference. */
  available: boolean
  /** Resolved command path, when detected (wsl.exe for a WSL launch). */
  command?: string
  hint?: string
  /** Which install a new session would use, when available. */
  runtime?: Runtime
  /** The Windows install found, if any (regardless of preference). */
  windowsCommand?: string
  /** Whether WSL has it: true/false, or null while that is not known yet. */
  wslAvailable: boolean | null
  /** The preference in effect. */
  pref: RuntimePref
}

export interface SkillInfo {
  id: string
  name: string
  description: string
  /** Absolute path to the skill directory. */
  path: string
  /** Which root it came from: the shared library (~/.agents/skills), ~/.claude, or a project dir. */
  source: string
  hasSkillMd: boolean
}

/** A skill opened in the editor: SKILL.md text plus what may be done to it. */
export interface SkillDetail extends SkillInfo {
  content: string
  editable: boolean
  /** Only skills in ~/.agents/skills or ~/.claude/skills, never a project's. */
  deletable: boolean
}

/** What distributing ~/.agents/skills to every AI's folder did. */
export interface SkillDistributeResult {
  distributed: string[]
  /** Previously distributed skills taken out of the AI folders. */
  removed: string[]
  targets: number
}

// ---- AI Scheduled Jobs (main/scheduler.ts) ------------------------------------

export type ScheduleKind = 'once' | 'interval' | 'daily' | 'cron'

export interface ScheduledJob {
  id: string
  name: string
  enabled: boolean
  kind: ScheduleKind
  /** ISO timestamp for 'once' (optional if created with delayMinutes). */
  runAt?: string
  /** Interval in minutes (1..10080) for 'interval'. */
  everyMinutes?: number
  /** Local 24h time 'HH:MM' for 'daily'. */
  dailyTime?: string
  /** Standard 5-field cron ('min hour dom month dow') for 'cron'. */
  cronExpr?: string
  provider: Provider
  prompt: string
  cwd?: string
  groupId?: string | null
  accountId?: string
  model?: string
  readOnly?: boolean
  /** Optional existing tab id to reuse if alive when firing. */
  targetTabId?: string
  /** Who created the job: 'local' (or absent) for this PC, else the paired LAN device id. */
  createdBy?: string
  createdAt: number
  nextRunAt: number | null
  lastRunAt?: number
  lastStatus?: 'running' | 'ok' | 'error'
  lastError?: string
  runCount: number
}

export interface CreateScheduleInput {
  name: string
  enabled?: boolean
  kind: ScheduleKind
  runAt?: string
  delayMinutes?: number
  everyMinutes?: number
  dailyTime?: string
  cronExpr?: string
  provider: Provider
  prompt: string
  cwd?: string
  groupId?: string | null
  accountId?: string
  model?: string
  readOnly?: boolean
  targetTabId?: string
}

// ---- Antigravity Official Remote Control Relay (main/agy-remote.ts) -----------

export interface AgyRemoteStatus {
  agyAvailable: boolean
  running: boolean
  instanceName?: string
  rawOutput: string
  mcpRegistered: boolean
  bridgeEnabled: boolean
  dashboardUrl: string
}
