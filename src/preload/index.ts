import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type {
  BridgeOpenTabRequest,
  CreateSessionOptions,
  SessionInfo,
  ProviderMeta,
  SkillDetail,
  SkillDistributeResult,
  SkillInfo,
  Account,
  AccountProvider,
  AgyRemoteStatus,
  LinkPairRequest,
  LinkState,
  AppPaths,
  AppSettings,
  CreateScheduleInput,
  LoginUrlEvent,
  ScheduledJob,
  SessionSnapshot,
  LaunchAtLoginState,
  SessionAttentionEvent,
  SessionAuthRestartEvent,
  SessionBusyEvent,
  LanDevice,
  LanRemoteTab,
  LanState,
  McpInfo,
  McpCli,
  SetupAuthReport,
  SetupEnvReport,
  SetupMcpReport,
  SessionExportResult,
  SessionImportOptions,
  SessionImportResult,
  SyncCategory,
  UpdateCheckResult
} from '../shared/types'

type Unsubscribe = () => void

function subscribe<T>(channel: string, cb: (payload: T) => void): Unsubscribe {
  const listener = (_e: IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api = {
  listProviders: (): Promise<ProviderMeta[]> => ipcRenderer.invoke('providers:list'),

  // Skills
  listSkills: (): Promise<SkillInfo[]> => ipcRenderer.invoke('skills:list'),
  createSkill: (name: string, description: string, content?: string): Promise<SkillInfo> =>
    ipcRenderer.invoke('skills:create', name, description, content),
  readSkill: (skillPath: string): Promise<SkillDetail> => ipcRenderer.invoke('skills:read', skillPath),
  saveSkill: (skillPath: string, content: string): Promise<SkillDetail> =>
    ipcRenderer.invoke('skills:save', skillPath, content),
  deleteSkill: (skillPath: string): Promise<void> => ipcRenderer.invoke('skills:delete', skillPath),
  distributeSkills: (): Promise<SkillDistributeResult> => ipcRenderer.invoke('skills:distribute'),

  // Settings + Claude accounts
  getSettings: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
  updateSettings: (patch: Partial<AppSettings>): Promise<AppSettings> =>
    ipcRenderer.invoke('settings:update', patch),
  getLaunchAtLogin: (): Promise<LaunchAtLoginState> =>
    ipcRenderer.invoke('settings:getLaunchAtLogin'),
  setLaunchAtLogin: (enabled: boolean): Promise<LaunchAtLoginState> =>
    ipcRenderer.invoke('settings:setLaunchAtLogin', enabled),
  addAccount: (label: string, provider?: AccountProvider): Promise<Account> =>
    ipcRenderer.invoke('accounts:add', label, provider),
  renameAccount: (id: string, label: string): Promise<AppSettings> =>
    ipcRenderer.invoke('accounts:rename', id, label),
  removeAccount: (id: string): Promise<AppSettings> => ipcRenderer.invoke('accounts:remove', id),
  setCurrentAccount: (id: string | null, provider?: AccountProvider): Promise<AppSettings> =>
    ipcRenderer.invoke('accounts:setCurrent', id, provider),

  // Setup wizard (main/setup.ts)
  setupCheckEnv: (): Promise<SetupEnvReport> => ipcRenderer.invoke('setup:checkEnv'),
  setupCheckAuth: (): Promise<SetupAuthReport> => ipcRenderer.invoke('setup:checkAuth'),
  setupCheckMcp: (): Promise<SetupMcpReport> => ipcRenderer.invoke('setup:checkMcp'),
  /** Register baguette's MCP server with that CLI; resolves with the fresh status. */
  setupRegisterMcp: (cli: McpCli): Promise<SetupMcpReport> => ipcRenderer.invoke('setup:registerMcp', cli),

  // App housekeeping
  getAppPaths: (): Promise<AppPaths> => ipcRenderer.invoke('app:paths'),
  /** Open an existing folder in Explorer (main refuses anything else). */
  openDir: (dirPath: string): Promise<void> => ipcRenderer.invoke('app:openDir', dirPath),
  openAppPath: (target: 'userData' | 'logs'): Promise<string> =>
    ipcRenderer.invoke('app:openPath', target),
  /** Append to the main-process log file (renderer crashes, rejected IPC). */
  log: (level: 'info' | 'warn' | 'error', message: string): void =>
    ipcRenderer.send('app:log', level, message),
  /**
   * Ask main to raise an OS notification for a session that needs the user.
   * Main only does so when the window isn't in front — see index.ts.
   */
  notifyAttention: (sessionId: string, title: string, body: string): void =>
    ipcRenderer.send('app:notifyAttention', sessionId, title, body),
  /** Main-process errors that were caught and logged, surfaced as a toast. */
  onAppError: (cb: (message: string) => void): Unsubscribe => subscribe('app:error', cb),

  // Updates from GitHub Releases — see main/updater.ts.
  checkForUpdate: (): Promise<UpdateCheckResult> => ipcRenderer.invoke('update:check'),
  /** Downloads, verifies, launches the installer and quits; rejects if it can't. */
  installUpdate: (): Promise<void> => ipcRenderer.invoke('update:install'),
  /** Open the project's GitHub Releases page in the browser. */
  openReleasePage: (): Promise<void> => ipcRenderer.invoke('update:openReleasePage'),
  /** Result of a scheduled (launch / periodic) check. */
  onUpdateResult: (cb: (r: UpdateCheckResult) => void): Unsubscribe =>
    subscribe('update:result', cb),
  /** The user clicked a notification: switch to that session. */
  onActivateRequest: (cb: (sessionId: string) => void): Unsubscribe =>
    subscribe('session:activateRequest', cb),

  // baguette-link (main/link-host.ts)
  getLinkState: (): Promise<LinkState> => ipcRenderer.invoke('link:state'),
  approveLinkPairing: (id: string): Promise<void> => ipcRenderer.invoke('link:approve', id),
  denyLinkPairing: (id: string): Promise<void> => ipcRenderer.invoke('link:deny', id),
  revokeLinkDevice: (id: string): Promise<boolean> => ipcRenderer.invoke('link:revoke', id),
  setLinkAllowed: (id: string, keys: string[]): Promise<LinkState> => ipcRenderer.invoke('link:setAllowed', id, keys),
  onLinkChanged: (cb: (s: LinkState) => void): Unsubscribe => subscribe('link:changed', cb),
  onLinkPairRequest: (cb: (r: LinkPairRequest) => void): Unsubscribe => subscribe('link:pairRequest', cb),

  // 內網裝置 (main/lan.ts)
  getLanState: (): Promise<LanState> => ipcRenderer.invoke('lan:state'),
  /** Show a pairing code on this PC; resolves with it. */
  startLanPairing: (): Promise<{ code: string; expiresAt: number }> => ipcRenderer.invoke('lan:startPairing'),
  cancelLanPairing: (): Promise<void> => ipcRenderer.invoke('lan:cancelPairing'),
  pairLanDevice: (target: { deviceId?: string; address?: string }, code: string): Promise<LanDevice> =>
    ipcRenderer.invoke('lan:pair', target, code),
  /** Look a device up by IP, for when discovery can't see it. */
  probeLanAddress: (address: string): Promise<LanDevice> => ipcRenderer.invoke('lan:probe', address),
  unpairLanDevice: (id: string): Promise<void> => ipcRenderer.invoke('lan:unpair', id),
  setLanAllowWrite: (id: string, allow: boolean): Promise<void> =>
    ipcRenderer.invoke('lan:setAllowWrite', id, allow),
  setLanAllowShell: (id: string, allow: boolean): Promise<void> =>
    ipcRenderer.invoke('lan:setAllowShell', id, allow),
  /** The bridge tabs this PC opened on a paired one. */
  listLanTabs: (deviceId: string): Promise<{ tabs: LanRemoteTab[] }> =>
    ipcRenderer.invoke('lan:call', deviceId, { kind: 'list' }),
  lanTabScreen: (deviceId: string, tabId: string, lines = 40): Promise<LanRemoteTab> =>
    ipcRenderer.invoke('lan:call', deviceId, { kind: 'screen', id: tabId, lines }),
  closeLanTab: (deviceId: string, tabId: string): Promise<void> =>
    ipcRenderer.invoke('lan:call', deviceId, { kind: 'close', id: tabId }),
  getMcpInfo: (): Promise<McpInfo> => ipcRenderer.invoke('lan:mcpInfo'),
  /** Tick / untick syncing a category with a paired PC (main/lan-sync.ts). */
  setLanSync: (deviceId: string, category: SyncCategory, on: boolean): Promise<void> =>
    ipcRenderer.invoke('lan:setSync', deviceId, category, on),
  syncLanNow: (deviceId: string): Promise<void> => ipcRenderer.invoke('lan:syncNow', deviceId),
  onLanChanged: (cb: (s: LanState) => void): Unsubscribe => subscribe('lan:changed', cb),
  /** Pairing finished (on either side). */
  onLanPaired: (cb: (d: { id: string; name: string }) => void): Unsubscribe => subscribe('lan:paired', cb),

  // Native dialogs & appearance
  pickDirectory: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickDirectory'),
  pickImage: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickImage'),
  readBackgroundImage: (imagePath?: string): Promise<string | null> =>
    ipcRenderer.invoke('appearance:readBackgroundImage', imagePath),

  // AI Scheduled Jobs (main/scheduler.ts)
  listSchedules: (): Promise<ScheduledJob[]> => ipcRenderer.invoke('schedules:list'),
  createSchedule: (input: CreateScheduleInput): Promise<ScheduledJob> =>
    ipcRenderer.invoke('schedules:create', input),
  updateSchedule: (id: string, patch: Partial<CreateScheduleInput>): Promise<ScheduledJob | null> =>
    ipcRenderer.invoke('schedules:update', id, patch),
  deleteSchedule: (id: string): Promise<boolean> => ipcRenderer.invoke('schedules:delete', id),
  toggleSchedule: (id: string, enabled: boolean): Promise<ScheduledJob | null> =>
    ipcRenderer.invoke('schedules:toggle', id, enabled),
  runScheduleNow: (id: string): Promise<ScheduledJob | null> => ipcRenderer.invoke('schedules:runNow', id),
  onSchedulesChanged: (cb: (jobs: ScheduledJob[]) => void): Unsubscribe => subscribe('schedules:changed', cb),

  // Official Antigravity remote-control relay (main/agy-remote.ts)
  getAgyRemoteStatus: (): Promise<AgyRemoteStatus> => ipcRenderer.invoke('agyRemote:status'),
  startAgyRemote: (opts?: { name?: string; sessionScoped?: boolean }): Promise<AgyRemoteStatus> =>
    ipcRenderer.invoke('agyRemote:start', opts),
  stopAgyRemote: (): Promise<AgyRemoteStatus> => ipcRenderer.invoke('agyRemote:stop'),
  openAgyRemoteDashboard: (): Promise<void> => ipcRenderer.invoke('agyRemote:openDashboard'),

  // Clipboard (bypasses the renderer's own clipboard permissions for reliable paste/copy)
  readClipboardText: (): Promise<string> => ipcRenderer.invoke('clipboard:readText'),
  writeClipboardText: (text: string): Promise<void> => ipcRenderer.invoke('clipboard:writeText', text),
  /** Clipboard image spilled to a temp PNG, or null if there isn't one. */
  readClipboardImageAsFile: (): Promise<string | null> =>
    ipcRenderer.invoke('clipboard:readImageAsFile'),

  /**
   * Absolute path of a dropped File. `File.path` was removed from Electron, so
   * this is the supported replacement — and it has to live in the preload
   * because webUtils is not exposed to a sandboxed renderer.
   */
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),

  // Sessions
  createSession: (opts: CreateSessionOptions): Promise<SessionInfo> =>
    ipcRenderer.invoke('session:create', opts),
  listSessions: (): Promise<SessionInfo[]> => ipcRenderer.invoke('session:list'),
  /** Mark this session's terminal as ready and get any output it missed. */
  attachSession: (id: string): Promise<string> => ipcRenderer.invoke('session:attach', id),
  writeSession: (id: string, data: string): void => ipcRenderer.send('session:write', id, data),
  resizeSession: (id: string, cols: number, rows: number): void =>
    ipcRenderer.send('session:resize', id, cols, rows),
  killSession: (id: string): void => ipcRenderer.send('session:kill', id),
  /** Re-spawn the process in place, resuming the same conversation. */
  restartSession: (id: string): Promise<SessionInfo | null> =>
    ipcRenderer.invoke('session:restart', id),
  /** Restart with another --model (resumed); '' = the CLI's default. */
  setSessionModel: (id: string, model: string): Promise<SessionInfo | null> =>
    ipcRenderer.invoke('session:setModel', id, model),
  /** Restart under another account of the tab's CLI (null = default); a new conversation. */
  switchSessionAccount: (id: string, accountId: string | null): Promise<SessionInfo | null> =>
    ipcRenderer.invoke('session:switchAccount', id, accountId),

  // Open-tab snapshot (restore tabs across app restarts)
  getSessionSnapshot: (): Promise<SessionSnapshot> => ipcRenderer.invoke('sessions:getSnapshot'),
  saveSessionSnapshot: (snap: SessionSnapshot): Promise<void> =>
    ipcRenderer.invoke('sessions:saveSnapshot', snap),
  exportSessions: (): Promise<SessionExportResult> => ipcRenderer.invoke('session:exportBundle'),
  importSessions: (opts?: SessionImportOptions): Promise<SessionImportResult> =>
    ipcRenderer.invoke('session:importBundle', opts),

  onData: (cb: (p: { id: string; data: string }) => void): Unsubscribe =>
    subscribe('session:data', cb),
  onExit: (cb: (p: { id: string; code: number }) => void): Unsubscribe =>
    subscribe('session:exit', cb),
  onStatus: (cb: (info: SessionInfo) => void): Unsubscribe => subscribe('session:status', cb),

  // Agent bridge (main/agent-bridge.ts): main asks, the renderer opens/closes the tab.
  onBridgeOpenTab: (cb: (req: BridgeOpenTabRequest) => void): Unsubscribe => subscribe('bridge:openTab', cb),
  bridgeOpenTabResult: (r: { reqId: string; id?: string; error?: string }): void =>
    ipcRenderer.send('bridge:openTab:result', r),
  onBridgeCloseTab: (cb: (p: { id: string }) => void): Unsubscribe => subscribe('bridge:closeTab', cb),
  /** An AI renamed a tab (baguette_rename_tab). */
  onBridgeRenameTab: (cb: (p: { id: string; name: string }) => void): Unsubscribe =>
    subscribe('bridge:renameTab', cb),
  /** An AI moved a tab to another group (null = 未分組). */
  onBridgeMoveTab: (cb: (p: { id: string; groupId: string | null }) => void): Unsubscribe =>
    subscribe('bridge:moveTab', cb),
  /** An AI deleted a group; the renderer re-files its tabs like its own ✕ does. */
  onBridgeDeleteGroup: (cb: (p: { id: string }) => void): Unsubscribe => subscribe('bridge:deleteGroup', cb),
  /** An AI switched a tab to another account (the tab was already restarted under it). */
  onBridgeSetTabAccount: (cb: (p: { id: string; accountId: string | null }) => void): Unsubscribe =>
    subscribe('bridge:setTabAccount', cb),
  /** Main changed settings on its own (an AI edited groups or the current account). */
  onSettingsChanged: (cb: (s: AppSettings) => void): Unsubscribe => subscribe('settings:changed', cb),
  /** Tell main a tab's display name, so the bridge lists it under the same name. */
  setSessionName: (id: string, name: string): void => ipcRenderer.send('session:setName', id, name),
  /** Tell main which group a tab is in, so the bridge reports it. */
  syncSessionGroup: (id: string, groupId: string | null): void => ipcRenderer.send('session:setGroup', id, groupId),
  bridgeReady: (): void => ipcRenderer.send('bridge:ready'),
  onLoginUrl: (cb: (p: LoginUrlEvent) => void): Unsubscribe => subscribe('session:loginUrl', cb),
  /** Output started/stopped flowing — drives the sidebar's activity indicator. */
  onBusy: (cb: (p: SessionBusyEvent) => void): Unsubscribe => subscribe('session:busy', cb),
  /** A session went quiet after working, or rang the bell — see main/activity.ts. */
  onAttention: (cb: (p: SessionAttentionEvent) => void): Unsubscribe =>
    subscribe('session:attention', cb),
  /** Tabs that were stuck on login and got restarted after another tab signed in. */
  onAuthRestart: (cb: (p: SessionAuthRestartEvent) => void): Unsubscribe =>
    subscribe('session:authRestart', cb)
}

export type BaguetteApi = typeof api

contextBridge.exposeInMainWorld('api', api)
