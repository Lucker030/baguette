import { create } from 'zustand'
import type {
  AccountProvider,
  AppSettings,
  AttentionReason,
  UpdateCheckResult,
  Provider,
  ProviderMeta,
  RuntimePref,
  SessionGroup,
  SessionInfo,
  SessionLaunch,
  PersistedTab,
  TerminalTheme
} from '@shared/types'
import {
  BACKGROUND_BLUR_MAX,
  BACKGROUND_BLUR_MIN,
  BACKGROUND_OPACITY_MAX,
  BACKGROUND_OPACITY_MIN,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN
} from '@shared/types'
import { PROVIDER_UI } from '../providerUi'

type MainView = 'terminal' | 'skills' | 'schedules' | 'devices' | 'settings'

/** Record key for a group selector; '' represents the implicit "未分組" bucket. */
const groupKey = (id: string | null): string => id ?? ''

/** Guards init() against StrictMode's double-invoked mount effect. */
let initialized = false

interface AppState {
  sessions: SessionInfo[]
  activeId: string | null
  view: MainView
  providers: ProviderMeta[]
  providersLoaded: boolean
  settings: AppSettings | null
  /** Working directory for the next new session (defaults to settings.defaultCwd). */
  nextCwd: string
  /** Login URLs detected in login-flow sessions, keyed by session id. */
  loginUrls: Record<string, string>

  // ---- Groups ----------------------------------------------------------------
  /** Currently selected group; new sessions attach here. null = 未分組. */
  selectedGroupId: string | null
  /** Session id -> group id (null = 未分組). Ephemeral: sessions don't persist. */
  sessionGroupId: Record<string, string | null>
  /** Session id -> custom display name. Ephemeral: sessions don't persist. */
  sessionName: Record<string, string>
  /** Session id -> Claude conversation UUID (from --session-id/--resume), for restore. */
  sessionClaudeId: Record<string, string>
  /** Session id -> Claude account binding, so restore reuses the same identity. */
  sessionAccountId: Record<string, string>
  /** True while restore is replaying tabs, to suppress snapshot churn. */
  restoring: boolean
  /** Group key -> the session last activated within it (for one-click jump). */
  groupLastActive: Record<string, string>
  /** Group key -> collapsed in the sidebar. */
  collapsedGroups: Record<string, boolean>
  /** Transient error toasts, e.g. surfaced from a rejected IPC call. */
  toasts: { id: string; message: string }[]
  /**
   * True while a session is being spawned. Launch controls disable on it:
   * spawning goes through a WSL login shell and is slow enough that an
   * impatient second click lands first, which for the 登入 flow means two tabs
   * racing an OAuth exchange against the same CLAUDE_CONFIG_DIR.
   */
  creating: boolean

  // ---- Activity ----------------------------------------------------------------
  /** Session id -> output is currently flowing (spinner in the sidebar). */
  sessionBusy: Record<string, boolean>
  /**
   * Sessions that finished something (or rang the bell) while the user was
   * not looking at them. Cleared by looking: activating the tab, typing into
   * it, or focusing the window while it is the active tab.
   */
  attention: Record<string, AttentionReason>
  /** xterm font size for every terminal; mirrors settings.terminalFontSize. */
  terminalFontSize: number
  /** Data URL of the configured background image, loaded via main IPC. */
  backgroundImageUrl: string | null
  /**
   * Bumped by the search shortcut. The active TerminalView watches it and
   * opens its search bar — the terminal owns the xterm instance, the shortcut
   * handler doesn't.
   */
  searchRequest: number
  /** Last update-folder scan, from launch, the timer, or the 設定 button. */
  update: UpdateCheckResult | null
  /** True while the installer is being staged; the app quits on success. */
  installingUpdate: boolean
  /** The setup wizard (SetupWizard.tsx) is showing. */
  setupOpen: boolean
  /** The command palette (Ctrl+K) is showing. */
  paletteOpen: boolean
  /** Live sidebar width; follows a drag before it is saved to settings. */
  sidebarWidth: number
  sidebarCollapsed: boolean
  /** Windows OS build number, passed to xterm's windowsPty option. */
  windowsBuild?: number
  /** Last measured terminal grid dimensions, used to spawn new PTYs at the right size. */
  terminalSize: { cols: number; rows: number } | null
  setTerminalSize: (cols: number, rows: number) => void

  init: () => Promise<void>
  createSession: (
    provider: Provider,
    opts?: {
      accountId?: string
      autoOpenLoginUrl?: boolean
      /** How to hook into the CLI's history; defaults to a brand-new conversation. */
      launch?: SessionLaunch
      /** Explicit cwd (restore); otherwise the pending nextCwd is used. */
      cwd?: string
      /** Explicit group (restore); otherwise the currently selected group. */
      groupId?: string | null
      /** Custom tab name to reattach (restore). */
      name?: string
      /** Start the CLI read-only (agent-bridge tabs). */
      readOnly?: boolean
      /** Switch to the new tab; defaults to true. */
      focus?: boolean
      /** `--model` for the CLI (an AI asked for it, or a restored tab had one). */
      model?: string
    }
  ) => Promise<SessionInfo>
  /** New-conversation / continue-last / pick-a-save wrappers used by the UI. */
  newSession: (provider: Provider) => Promise<void>
  continueSession: (provider: Provider) => Promise<void>
  pickSession: (provider: Provider) => Promise<void>
  /** Persist the current set of Claude/Codex tabs to the on-disk snapshot. */
  persistSnapshot: () => void
  closeSession: (id: string) => void
  /** Kill and remove every session belonging to `groupId` (null = ungrouped). */
  clearGroup: (groupId: string | null) => void
  /** Kill and remove every open session across all groups. */
  clearAllSessions: () => void
  setActive: (id: string) => void
  renameSession: (id: string, name: string) => void
  setView: (view: MainView) => void
  applyStatus: (info: SessionInfo) => void
  dismissLoginUrl: (id: string) => void

  // Group actions
  addGroup: (name: string, accountId: string) => Promise<void>
  renameGroup: (id: string, name: string) => Promise<void>
  setGroupAccount: (id: string, accountId: string) => Promise<void>
  removeGroup: (id: string) => Promise<void>
  /** Re-file tabs locally after main already deleted a group (no updateSettings write-back). */
  refileDeletedGroup: (id: string, nextSettings?: AppSettings) => void
  /** Empty 未分組 into the first group, so the bucket disappears (needs a group). */
  removeUngrouped: () => void
  selectGroup: (id: string | null) => void
  moveSessionToGroup: (sessionId: string, groupId: string | null) => void
  /**
   * Drag-and-drop in the sidebar: put `dragId` just before/after `targetId`,
   * in the target's group. The order of `sessions` is the sidebar order
   * within a group, and is what the snapshot saves.
   */
  reorderSession: (dragId: string, targetId: string, position: 'before' | 'after') => void
  toggleGroupCollapse: (id: string | null) => void

  // Settings + accounts
  refreshSettings: () => Promise<void>
  setNextCwd: (path: string) => void
  pickNextCwd: () => Promise<void>
  saveDefaultCwd: (path: string) => Promise<void>
  setRestoreTabs: (enabled: boolean) => Promise<void>
  addAccount: (label: string, provider?: AccountProvider) => Promise<void>
  renameAccount: (id: string, label: string) => Promise<void>
  removeAccount: (id: string) => Promise<void>
  setCurrentAccount: (id: string | null, provider?: AccountProvider) => Promise<void>
  /** Choose Windows / WSL / auto for one provider, then re-detect. */
  setRuntimePref: (provider: Provider, pref: RuntimePref) => Promise<void>
  refreshProviders: () => Promise<void>

  // Toasts
  pushToast: (message: string) => void
  dismissToast: (id: string) => void

  // Activity + keyboard navigation
  clearAttention: (id: string) => void
  /** Sidebar order (未分組 first, then each group in settings order). */
  orderedSessionIds: () => string[]
  activateRelative: (delta: number) => void
  activateNth: (n: number) => void
  closeActiveSession: () => void
  /** Re-spawn a tab's process in place (same conversation). */
  restartSession: (id: string) => Promise<void>
  setTerminalFontSize: (size: number) => Promise<void>
  setTerminalFontFamily: (family: string) => Promise<void>
  setTerminalTheme: (theme: TerminalTheme) => Promise<void>
  setBackgroundImage: (imagePath: string) => Promise<void>
  setBackgroundOpacity: (opacity: number) => Promise<void>
  setBackgroundBlur: (blur: number) => Promise<void>
  requestSearch: () => void
  setCloseToTray: (enabled: boolean) => Promise<void>
  setNotifyOnAttention: (enabled: boolean) => Promise<void>
  setAgentBridge: (enabled: boolean) => Promise<void>
  setAutoApprove: (provider: Provider, enabled: boolean) => Promise<void>
  setLanEnabled: (enabled: boolean) => Promise<void>
  setLanDeviceName: (name: string) => Promise<void>
  setLinkEnabled: (enabled: boolean) => Promise<void>
  /** '' = automatic. */
  setLanInterface: (address: string) => Promise<void>

  // Setup wizard, palette, sidebar
  openSetup: () => void
  /** Close the wizard; 略過 and 完成 both mark setup as done so it stops auto-opening. */
  closeSetup: () => Promise<void>
  setPaletteOpen: (open: boolean) => void
  /** `persist` false while dragging (live), true on release. */
  setSidebarWidth: (width: number, persist: boolean) => Promise<void>
  toggleSidebar: () => Promise<void>
  /** Drag-and-drop of group headers; reorders settings.groups. */
  reorderGroup: (dragId: string, targetId: string, position: 'before' | 'after') => Promise<void>
  /** Restart a tab with another model ('' = the CLI's default), resuming it. */
  setSessionModel: (id: string, model: string) => Promise<void>
  /** Restart a tab under another account of its CLI (null = the default). */
  switchSessionAccount: (id: string, accountId: string | null) => Promise<void>

  // Updates
  setCheckUpdatesOnLaunch: (enabled: boolean) => Promise<void>
  checkForUpdate: () => Promise<void>
  installUpdate: () => Promise<void>
}

/** Display name for notifications and the sidebar when no custom name is set. */
export function sessionLabel(s: AppState, id: string): string {
  const custom = s.sessionName[id]
  if (custom) return custom
  const info = s.sessions.find((x) => x.id === id)
  if (!info) return id
  const nth = s.sessions.filter((x) => x.provider === info.provider).findIndex((x) => x.id === id) + 1
  return `${PROVIDER_UI[info.provider].label} #${nth}`
}

/** Whether the user is, right now, looking at this session. */
function isOnScreen(s: AppState, id: string): boolean {
  return s.view === 'terminal' && s.activeId === id && typeof document !== 'undefined' && document.hasFocus()
}

/**
 * Tell main which group a tab is in, so the agent bridge's tab list
 * (baguette_list_tabs) reports it. Optional-chained: older preloads and the
 * test double don't have it.
 */
function syncGroup(id: string, groupId: string | null): void {
  window.api.syncSessionGroup?.(id, groupId)
}

const AI_PROVIDERS: Provider[] = ['claude', 'codex', 'copilot', 'antigravity']

/** Detection finished (WSL answered too) and found no AI CLI anywhere. */
export function noAiCli(providers: ProviderMeta[]): boolean {
  const ai = providers.filter((p) => AI_PROVIDERS.includes(p.id))
  return ai.length > 0 && ai.every((p) => !p.available && p.wslAvailable !== null)
}

/**
 * The wizard was closed this run: the no-CLI rule must not reopen it on the
 * next provider re-check. (setupCompleted covers later launches.)
 */
let setupDismissed = false

/** Move `dragId` just before/after `targetId` in a list of things with ids. */
export function moveById<T extends { id: string }>(
  list: T[],
  dragId: string,
  targetId: string,
  position: 'before' | 'after'
): T[] | null {
  if (dragId === targetId) return null
  const dragged = list.find((x) => x.id === dragId)
  if (!dragged || !list.some((x) => x.id === targetId)) return null
  const rest = list.filter((x) => x.id !== dragId)
  const idx = rest.findIndex((x) => x.id === targetId)
  rest.splice(position === 'before' ? idx : idx + 1, 0, dragged)
  return rest
}

export const useApp = create<AppState>((set, get) => {
  const closeIds = (ids: string[]): void => {
    const dead = new Set(ids)
    if (dead.size === 0) return
    for (const sid of dead) window.api.killSession(sid)
    const drop = <T,>(rec: Record<string, T>): Record<string, T> => {
      const next = { ...rec }
      for (const sid of dead) delete next[sid]
      return next
    }
    set((s) => {
      const sessions = s.sessions.filter((x) => !dead.has(x.id))
      let activeId = s.activeId
      if (activeId && dead.has(activeId)) {
        activeId = sessions.length ? sessions[sessions.length - 1].id : null
      }
      const groupLastActive = { ...s.groupLastActive }
      for (const k of Object.keys(groupLastActive)) {
        if (dead.has(groupLastActive[k])) delete groupLastActive[k]
      }
      return {
        sessions,
        activeId,
        loginUrls: drop(s.loginUrls),
        sessionGroupId: drop(s.sessionGroupId),
        groupLastActive,
        sessionName: drop(s.sessionName),
        sessionClaudeId: drop(s.sessionClaudeId),
        sessionAccountId: drop(s.sessionAccountId),
        attention: drop(s.attention),
        sessionBusy: drop(s.sessionBusy)
      }
    })
    get().persistSnapshot()
  }

  return {
  sessions: [],
  activeId: null,
  view: 'terminal',
  providers: [],
  providersLoaded: false,
  settings: null,
  nextCwd: '',
  loginUrls: {},
  selectedGroupId: null,
  sessionGroupId: {},
  sessionName: {},
  sessionClaudeId: {},
  sessionAccountId: {},
  restoring: false,
  groupLastActive: {},
  collapsedGroups: {},
  toasts: [],
  creating: false,
  sessionBusy: {},
  attention: {},
  terminalFontSize: TERMINAL_FONT_SIZE_DEFAULT,
  backgroundImageUrl: null,
  searchRequest: 0,
  update: null,
  installingUpdate: false,
  setupOpen: false,
  paletteOpen: false,
  sidebarWidth: SIDEBAR_WIDTH_DEFAULT,
  sidebarCollapsed: false,
  windowsBuild: undefined,
  terminalSize: null,
  setTerminalSize: (cols, rows) => {
    if (cols < 1 || rows < 1) return
    const cur = get().terminalSize
    if (cur && cur.cols === cols && cur.rows === rows) return
    set({ terminalSize: { cols, rows } })
  },

  init: async () => {
    // React StrictMode double-invokes mount effects in development. Without
    // this guard that replays the whole tab snapshot twice, spawning a second
    // WSL `claude` per restored tab and duplicating every conversation.
    if (initialized) return
    initialized = true

    const [providers, settings] = await Promise.all([
      window.api.listProviders(),
      window.api.getSettings()
    ])
    set({
      providers,
      providersLoaded: true,
      settings,
      // With groups, start in the first one rather than 未分組: new tabs then
      // land in a real group, and 未分組 only exists while something is in it.
      selectedGroupId: settings.groups?.[0]?.id ?? null,
      nextCwd: settings.defaultCwd,
      terminalFontSize: settings.terminalFontSize ?? TERMINAL_FONT_SIZE_DEFAULT,
      sidebarWidth: settings.sidebarWidth ?? SIDEBAR_WIDTH_DEFAULT,
      sidebarCollapsed: settings.sidebarCollapsed === true,
      // A fresh install, or a machine with no AI CLI at all (nothing to do
      // here without one) — but only once detection has a full answer, so a
      // WSL probe still in flight can't make every CLI look missing.
      setupOpen: settings.setupCompleted === false || noAiCli(providers)
    })

    // Learn the Windows build number off the critical path so ConPTY heuristics stay accurate.
    void window.api.getAppPaths?.().then((p) => {
      if (p?.windowsBuild) set({ windowsBuild: p.windowsBuild })
    }).catch(() => {})

    if (settings.backgroundImage) {
      void window.api.readBackgroundImage?.(settings.backgroundImage).then((url) => {
        if (url) set({ backgroundImageUrl: url })
      }).catch(() => {})
    }

    // A WSL-only CLI can come back "unavailable" from a probe that failed
    // without an answer (a very slow cold start); main does not cache that,
    // so ask again a few times instead of showing 未偵測到 for the whole run.
    const recheck = (attempt: number): void => {
      // Also while WSL's answer is still unknown, so 設定 fills in that column.
      const missing = get().providers.some((p) => (!p.available && p.id !== 'shell') || p.wslAvailable === null)
      if (!missing || attempt > 3) return
      window.setTimeout(() => {
        void window.api
          .listProviders()
          .then((next) => {
            set({ providers: next })
            if (!setupDismissed && noAiCli(next)) set({ setupOpen: true })
            recheck(attempt + 1)
          })
          .catch(() => {})
      }, 15_000)
    }
    recheck(1)

    // Reflect PTY lifecycle pushed from the main process.
    window.api.onStatus((info) => get().applyStatus(info))
    window.api.onExit(({ id }) => {
      set((s) => ({
        sessions: s.sessions.map((x) =>
          x.id === id ? { ...x, status: 'exited' as const } : x
        )
      }))
    })
    window.api.onLoginUrl(({ id, url }) => {
      set((s) => ({ loginUrls: { ...s.loginUrls, [id]: url } }))
    })
    // Agent bridge: main asks for a tab and waits for the id; open it through
    // the same createSession every button uses so it is a normal tab in
    // every respect (sidebar, group, snapshot).
    // Where it goes: the group the AI named, else the group the user is in
    // (else the first group) — AIs used to be confined to one 「AI 討論區」
    // group, which the user asked to drop so an AI can organize tabs too.
    window.api.onBridgeOpenTab?.((req) => {
      const groupId =
        req.groupId !== undefined ? req.groupId : (get().selectedGroupId ?? get().settings?.groups[0]?.id ?? null)
      get()
        .createSession(req.provider, {
          launch: { kind: 'new' },
          cwd: req.cwd,
          accountId: req.accountId,
          name: req.name,
          readOnly: req.readOnly,
          focus: req.focus,
          model: req.model,
          groupId
        })
        .then((info) => window.api.bridgeOpenTabResult({ reqId: req.reqId, id: info.id }))
        .catch((e: unknown) =>
          window.api.bridgeOpenTabResult({ reqId: req.reqId, error: (e as Error)?.message ?? String(e) })
        )
    })
    window.api.onBridgeCloseTab?.(({ id }) => get().closeSession(id))
    window.api.onBridgeRenameTab?.(({ id, name }) => {
      if (get().sessions.some((x) => x.id === id)) get().renameSession(id, name)
    })
    window.api.onBridgeMoveTab?.(({ id, groupId }) => {
      if (get().sessions.some((x) => x.id === id)) get().moveSessionToGroup(id, groupId)
    })
    window.api.onBridgeDeleteGroup?.(({ id }) => get().refileDeletedGroup(id))
    window.api.onBridgeSetTabAccount?.(({ id, accountId }) => {
      if (!get().sessions.some((x) => x.id === id)) return
      // 'default' rather than nothing: a restored tab with no account falls
      // back to its group's, which is not what was switched to.
      set((s) => ({ sessionAccountId: { ...s.sessionAccountId, [id]: accountId ?? 'default' } }))
      get().persistSnapshot()
    })
    // Main changed settings itself (an AI created/renamed a group or switched
    // the current account). A group that vanished takes the selection with it.
    window.api.onSettingsChanged?.((next) => {
      set((s) => ({
        settings: next,
        selectedGroupId:
          s.selectedGroupId && !next.groups.some((g) => g.id === s.selectedGroupId)
            ? (next.groups[0]?.id ?? null)
            : s.selectedGroupId
      }))
    })
    // Tell main it may now send bridge requests: subscribed above, and — once
    // the font is in and a frame has been laid out — a new terminal will
    // measure its real size instead of a garbage one.
    void (document.fonts?.ready ?? Promise.resolve()).then(() =>
      requestAnimationFrame(() => window.api.bridgeReady?.())
    )
    window.api.onBusy?.(({ id, busy }) => {
      set((s) => ({ sessionBusy: { ...s.sessionBusy, [id]: busy } }))
    })
    window.api.onAttention?.(({ id, reason }) => {
      const s = get()
      if (!s.sessions.some((x) => x.id === id)) return
      // The tab the user is looking at can't be "unnoticed".
      if (isOnScreen(s, id)) return
      set({ attention: { ...s.attention, [id]: reason } })
      const label = sessionLabel(s, id)
      const body =
        reason === 'bell'
          ? '終端響鈴了'
          : reason === 'login'
            ? '登入已失效。在任一分頁 /login 後，其他卡住的分頁會自動重啟'
            : '已停下來，可能在等你回覆或確認'
      window.api.notifyAttention?.(id, `${label} 需要你`, body)
    })
    window.api.onAuthRestart?.(({ ids }) => {
      get().pushToast(`偵測到新的登入，已重啟 ${ids.length} 個卡在登入的分頁。`)
    })
    window.api.onActivateRequest?.((id) => {
      if (get().sessions.some((x) => x.id === id)) get().setActive(id)
    })
    window.api.onAppError?.((message) => get().pushToast(message))
    // Toasted here rather than in the devices screen: the target PC pairs
    // while nobody is necessarily looking at that screen.
    window.api.onLanPaired?.(({ name }) => get().pushToast(`已和「${name}」配對`))
    window.api.onUpdateResult?.((result) => {
      const previous = get().update
      set({ update: result })
      // Say it once per version, not on every six-hourly re-check.
      if (result.latestVersion && result.latestVersion !== previous?.latestVersion) {
        get().pushToast(`有新版本 ${result.latestVersion}（目前 ${result.currentVersion}），到「設定 → 更新」安裝。`)
      }
    })

    // The renderer was reloaded (a crash, or a manual reload) while the main
    // process — and every pty in it — kept running. Adopt those sessions
    // instead of replaying the snapshot, which would spawn each one a second
    // time. Names and groups are renderer state and are lost; the sessions
    // themselves, with their scrollback, are not.
    let live: SessionInfo[]
    try {
      live = (await window.api.listSessions?.()) ?? []
    } catch {
      live = []
    }
    if (live.length > 0) {
      const sessionClaudeId: Record<string, string> = {}
      const sessionGroupId: Record<string, string | null> = {}
      const sessionAccountId: Record<string, string> = {}
      // Groups are renderer state and were lost with the reload; file the
      // adopted tabs under the first group (未分組 if there is none).
      const fallback = settings.groups?.[0]?.id ?? null
      for (const info of live) {
        if (info.claudeSessionId) sessionClaudeId[info.id] = info.claudeSessionId
        if (info.accountId) sessionAccountId[info.id] = info.accountId
        sessionGroupId[info.id] = fallback
        syncGroup(info.id, fallback)
      }
      const activeId = live[live.length - 1].id
      set({ sessions: live, activeId, sessionClaudeId, sessionGroupId, sessionAccountId })
      get().pushToast('介面已重新載入，接回了仍在執行的 session。')
      return
    }

    // Reopen last session's tabs (each auto-continues its own CLI history).
    if (settings.restoreTabs) {
      let snap
      try {
        snap = await window.api.getSessionSnapshot()
      } catch {
        snap = null
      }
      if (snap && snap.tabs.length) {
        set({ restoring: true })
        try {
          for (const tab of snap.tabs) {
            // Resume by the tab's own captured id when we have one (see
            // pty-manager.ts's discoverClaudeSessionId — it reads back
            // Claude's real generated id after the fact, since an id WE
            // invent up front isn't honored under this machine's WSL
            // fallback). Without one, fall back to --continue (most-recent
            // conversation for that cwd+account) — which is also what
            // multiple tabs sharing one cwd collide on if none of them
            // happened to capture an id yet.
            //
            // Per-tab catch: one tab whose folder was renamed or lives on a
            // disconnected drive must not abort the tabs after it.
            try {
              await get().createSession(tab.provider, {
                launch: tab.claudeSessionId
                  ? { kind: 'resume', sessionId: tab.claudeSessionId }
                  : { kind: 'continue' },
                cwd: tab.cwd || undefined,
                groupId: tab.groupId,
                name: tab.name,
                accountId: tab.accountId,
                model: tab.model
              })
            } catch (e) {
              get().pushToast(
                `無法還原分頁${tab.cwd ? `（${tab.cwd}）` : ''}：${(e as Error).message ?? e}`
              )
            }
          }
        } finally {
          // Must run even if something above threw: leaving `restoring` true
          // makes persistSnapshot a permanent no-op, so nothing the user does
          // for the rest of the run would ever be saved.
          set({ restoring: false })
        }
        // activeIndex counts the restorable tabs as they were saved, which is
        // the order they were just recreated in. The active tab's group
        // becomes the selected one, so the sidebar opens where the user was.
        const target = get().sessions[snap.activeIndex]
        if (target) {
          set((s) => ({
            activeId: target.id,
            selectedGroupId: target.id in s.sessionGroupId ? s.sessionGroupId[target.id] : s.selectedGroupId
          }))
        }
        get().persistSnapshot()
      }
    }
  },

  createSession: async (provider, opts) => {
    const { nextCwd, selectedGroupId, settings } = get()
    // Restore may pin an explicit group; otherwise attach to the selected one.
    const targetGroup = opts && 'groupId' in opts ? (opts.groupId ?? null) : selectedGroupId
    // A group's bound account always wins over the globally "current" account,
    // so a session started while a "personal" group is selected can never end
    // up running under the "work" identity just because that happened to be
    // selected in the top bar. An explicitly passed accountId (e.g. the Claude
    // accounts screen's own "登入" button, or a restored tab) still takes
    // precedence over that.
    const group = targetGroup
      ? (settings?.groups ?? []).find((g) => g.id === targetGroup)
      : null
    const accountId = opts?.accountId ?? group?.accountId
    const s = get()
    let size = s.terminalSize
    if (!size && typeof window !== 'undefined' && window.innerWidth && window.innerHeight) {
      const side = s.sidebarCollapsed ? 0 : s.sidebarWidth
      const w = Math.max(320, window.innerWidth - side - 24)
      const h = Math.max(200, window.innerHeight - 64)
      size = {
        cols: Math.max(40, Math.floor(w / Math.max(6, s.terminalFontSize * 0.6))),
        rows: Math.max(12, Math.floor(h / Math.max(12, s.terminalFontSize * 1.2)))
      }
    }
    set({ creating: true })
    let info
    try {
      info = await window.api.createSession({
        provider,
        cwd: opts?.cwd ?? (nextCwd || undefined),
        cols: size?.cols,
        rows: size?.rows,
        accountId,
        autoOpenLoginUrl: opts?.autoOpenLoginUrl,
        launch: opts?.launch,
        readOnly: opts?.readOnly,
        model: opts?.model
      })
    } finally {
      set({ creating: false })
    }
    set((s) => {
      const sessionClaudeId = { ...s.sessionClaudeId }
      if (info.claudeSessionId) sessionClaudeId[info.id] = info.claudeSessionId
      const sessionAccountId = { ...s.sessionAccountId }
      if (accountId) sessionAccountId[info.id] = accountId
      const sessionName = { ...s.sessionName }
      if (opts?.name) sessionName[info.id] = opts.name
      const focus = opts?.focus !== false
      return {
        sessions: [...s.sessions, info],
        ...(focus ? { activeId: info.id, view: 'terminal' as const } : {}),
        sessionGroupId: { ...s.sessionGroupId, [info.id]: targetGroup },
        sessionClaudeId,
        sessionAccountId,
        sessionName,
        groupLastActive: { ...s.groupLastActive, [groupKey(targetGroup)]: info.id },
        collapsedGroups: { ...s.collapsedGroups, [groupKey(targetGroup)]: false }
      }
    })
    // The bridge lists every tab by name and group, so main hears both.
    if (opts?.name) window.api.setSessionName?.(info.id, opts.name)
    syncGroup(info.id, targetGroup)
    get().persistSnapshot()
    return info
  },

  newSession: async (provider) => {
    await get().createSession(provider, { launch: { kind: 'new' } })
  },
  continueSession: async (provider) => {
    await get().createSession(provider, { launch: { kind: 'continue' } })
  },
  pickSession: async (provider) => {
    await get().createSession(provider, { launch: { kind: 'pick' } })
  },

  persistSnapshot: () => {
    const s = get()
    if (s.restoring) return
    // Only agent tabs carry resumable conversation history worth restoring;
    // shell/copilot tabs are transient and skipped, and so are read-only
    // agent-bridge tabs (see SessionInfo.readOnly).
    const restorable = s.sessions.filter(
      (x) =>
        (x.provider === 'claude' || x.provider === 'codex' || x.provider === 'antigravity') && !x.readOnly
    )
    const tabs: PersistedTab[] = restorable.map((sess) => ({
      provider: sess.provider,
      cwd: sess.cwd,
      groupId: s.sessionGroupId[sess.id] ?? null,
      name: s.sessionName[sess.id],
      accountId: s.sessionAccountId[sess.id],
      claudeSessionId: s.sessionClaudeId[sess.id],
      model: sess.model
    }))
    const activeIndex = Math.max(
      0,
      restorable.findIndex((x) => x.id === s.activeId)
    )
    void window.api.saveSessionSnapshot({ tabs, activeIndex })
  },

  closeSession: (id) => closeIds([id]),

  clearGroup: (groupId) => {
    const s = get()
    const ids = s.sessions.filter((x) => (s.sessionGroupId[x.id] ?? null) === groupId).map((x) => x.id)
    closeIds(ids)
  },

  clearAllSessions: () => closeIds(get().sessions.map((x) => x.id)),

  setActive: (id) => {
    set((s) => {
      const gid = s.sessionGroupId[id] ?? null
      const attention = { ...s.attention }
      delete attention[id]
      return {
        activeId: id,
        view: 'terminal',
        selectedGroupId: gid,
        attention,
        groupLastActive: { ...s.groupLastActive, [groupKey(gid)]: id }
      }
    })
    get().persistSnapshot()
  },

  renameSession: (id, name) => {
    const label = name.trim().slice(0, 60)
    set((s) => {
      const sessionName = { ...s.sessionName }
      if (label) sessionName[id] = label
      else delete sessionName[id]
      return { sessionName }
    })
    // So the bridge lists the tab under the name the sidebar shows.
    window.api.setSessionName?.(id, label)
    get().persistSnapshot()
  },

  setView: (view) => set({ view }),

  dismissLoginUrl: (id) =>
    set((s) => {
      const loginUrls = { ...s.loginUrls }
      delete loginUrls[id]
      return { loginUrls }
    }),

  applyStatus: (info) => {
    // A claudeSessionId can arrive well after creation — discoverClaudeSessionId
    // (pty-manager.ts) reads it back from Claude's own transcript file once one
    // shows up, which is necessarily later than this session's initial
    // createSession() response. Capture it into sessionClaudeId (not just the
    // sessions list) and persist immediately, or the id never reaches disk and
    // this whole mechanism silently does nothing on the next restart.
    const prev = get().sessions.find((x) => x.id === info.id)
    // Main dropped the conversation id (an account switch starts a new
    // conversation), or the account changed under it: the old id must not
    // stay in the snapshot, or a restore would --resume the old conversation.
    const idCleared =
      !info.claudeSessionId && !!prev && (!!prev.claudeSessionId || prev.accountId !== info.accountId)
    set((s) => {
      const sessionClaudeId = { ...s.sessionClaudeId }
      if (info.claudeSessionId) sessionClaudeId[info.id] = info.claudeSessionId
      else if (idCleared) delete sessionClaudeId[info.id]
      return {
        // Replace rather than merge: `authState` and `message` are cleared by
        // being absent, and a merge would keep the stale value forever.
        sessions: s.sessions.map((x) => (x.id === info.id ? info : x)),
        sessionClaudeId
      }
    })
    // A model change (an AI switched it) must survive a restart too.
    if (info.claudeSessionId || idCleared || (prev && (prev.model !== info.model || prev.accountId !== info.accountId))) {
      get().persistSnapshot()
    }
  },

  // ---- Groups ----------------------------------------------------------------
  addGroup: async (name, accountId) => {
    const label = name.trim()
    if (!label) return
    const s = get()
    const id = `g${Date.now().toString(36)}`
    const groups: SessionGroup[] = [
      ...(s.settings?.groups ?? []),
      { id, name: label, accountId: accountId || 'default' }
    ]
    const settings = await window.api.updateSettings({ groups })
    set({ settings, selectedGroupId: id })
  },

  renameGroup: async (id, name) => {
    const label = name.trim()
    if (!label) return
    const s = get()
    const groups = (s.settings?.groups ?? []).map((g) => (g.id === id ? { ...g, name: label } : g))
    const settings = await window.api.updateSettings({ groups })
    set({ settings })
  },

  setGroupAccount: async (id, accountId) => {
    const s = get()
    const groups = (s.settings?.groups ?? []).map((g) => (g.id === id ? { ...g, accountId } : g))
    const settings = await window.api.updateSettings({ groups })
    set({ settings })
  },

  removeGroup: async (id) => {
    const groups = (get().settings?.groups ?? []).filter((g) => g.id !== id)
    const settings = await window.api.updateSettings({ groups })
    get().refileDeletedGroup(id, settings)
  },

  refileDeletedGroup: (id, nextSettings) => {
    // Read state right before committing: tabs or settings may have changed while awaiting.
    const s = get()
    const effectiveSettings = nextSettings ?? s.settings
    // Orphaned sessions go to the first remaining group, so deleting a group
    // doesn't bring back 未分組 the user may have just removed. With no
    // groups left they fall back to 未分組, the only bucket there is.
    const fallbackGroupId = (effectiveSettings?.groups ?? []).filter((g) => g.id !== id)[0]?.id ?? null
    const sessionGroupId = { ...s.sessionGroupId }
    const moved: string[] = []
    for (const sid of Object.keys(sessionGroupId)) {
      if (sessionGroupId[sid] === id) {
        sessionGroupId[sid] = fallbackGroupId
        moved.push(sid)
      }
    }
    const groupLastActive = { ...s.groupLastActive }
    delete groupLastActive[groupKey(id)]
    const collapsedGroups = { ...s.collapsedGroups }
    delete collapsedGroups[groupKey(id)]
    if (moved.length) collapsedGroups[groupKey(fallbackGroupId)] = false
    set({
      ...(nextSettings ? { settings: nextSettings } : {}),
      sessionGroupId,
      groupLastActive,
      collapsedGroups,
      selectedGroupId: s.selectedGroupId === id ? fallbackGroupId : s.selectedGroupId
    })
    for (const sid of moved) syncGroup(sid, fallbackGroupId)
    get().persistSnapshot()
  },

  removeUngrouped: () => {
    const s = get()
    const groups = s.settings?.groups ?? []
    // 未分組 is where tabs go when there is no group at all; it can't go away then.
    if (groups.length === 0) return
    const targetId = groups[0].id
    const sessionGroupId = { ...s.sessionGroupId }
    const moved: string[] = []
    for (const x of s.sessions) {
      if ((s.sessionGroupId[x.id] ?? null) === null) {
        sessionGroupId[x.id] = targetId
        moved.push(x.id)
      }
    }
    const groupLastActive = { ...s.groupLastActive }
    delete groupLastActive[groupKey(null)]
    const collapsedGroups = { ...s.collapsedGroups }
    delete collapsedGroups[groupKey(null)]
    collapsedGroups[targetId] = false
    set({
      sessionGroupId,
      groupLastActive,
      collapsedGroups,
      selectedGroupId: s.selectedGroupId === null ? targetId : s.selectedGroupId
    })
    for (const sid of moved) syncGroup(sid, targetId)
    get().persistSnapshot()
  },

  // Click a group: select it and jump straight to its last-used session (no
  // manual tab switching). Empty group just becomes the target for new sessions.
  selectGroup: (id) =>
    set((s) => {
      const members = s.sessions.filter((x) => (s.sessionGroupId[x.id] ?? null) === id)
      const remembered = s.groupLastActive[groupKey(id)]
      const target =
        (remembered && members.some((m) => m.id === remembered) && remembered) ||
        members[members.length - 1]?.id ||
        null
      return {
        selectedGroupId: id,
        view: 'terminal',
        activeId: target ?? s.activeId,
        collapsedGroups: { ...s.collapsedGroups, [groupKey(id)]: false }
      }
    }),

  moveSessionToGroup: (sessionId, groupId) => {
    set((s) => ({
      sessionGroupId: { ...s.sessionGroupId, [sessionId]: groupId },
      collapsedGroups: { ...s.collapsedGroups, [groupKey(groupId)]: false }
    }))
    syncGroup(sessionId, groupId)
    get().persistSnapshot()
  },

  reorderSession: (dragId, targetId, position) => {
    const s = get()
    const rest = moveById(s.sessions, dragId, targetId, position)
    if (!rest) return
    // Dropped next to a tab = into that tab's group.
    const groupId = s.sessionGroupId[targetId] ?? null
    set({
      sessions: rest,
      sessionGroupId: { ...s.sessionGroupId, [dragId]: groupId },
      collapsedGroups: { ...s.collapsedGroups, [groupKey(groupId)]: false }
    })
    syncGroup(dragId, groupId)
    get().persistSnapshot()
  },

  toggleGroupCollapse: (id) =>
    set((s) => ({
      collapsedGroups: { ...s.collapsedGroups, [groupKey(id)]: !s.collapsedGroups[groupKey(id)] }
    })),

  // ---- Settings + accounts ----------------------------------------------------
  refreshSettings: async () => {
    const settings = await window.api.getSettings()
    set({ settings })
  },

  setNextCwd: (path) => set({ nextCwd: path }),

  pickNextCwd: async () => {
    const dir = await window.api.pickDirectory()
    if (dir) set({ nextCwd: dir })
  },

  saveDefaultCwd: async (path) => {
    const settings = await window.api.updateSettings({ defaultCwd: path })
    set({ settings, nextCwd: path })
  },

  setRestoreTabs: async (enabled) => {
    const settings = await window.api.updateSettings({ restoreTabs: enabled })
    set({ settings })
  },

  addAccount: async (label, provider) => {
    await window.api.addAccount(label, provider)
    await get().refreshSettings()
  },

  renameAccount: async (id, label) => {
    const settings = await window.api.renameAccount(id, label)
    set({ settings })
  },

  removeAccount: async (id) => {
    const settings = await window.api.removeAccount(id)
    set({ settings })
  },

  setCurrentAccount: async (id, provider) => {
    const settings = await window.api.setCurrentAccount(id, provider)
    set({ settings })
  },

  setRuntimePref: async (provider, pref) => {
    const current = get().settings?.runtimePrefs ?? {}
    const settings = await window.api.updateSettings({ runtimePrefs: { ...current, [provider]: pref } })
    set({ settings })
    // Availability, the command and the hint all depend on the preference.
    await get().refreshProviders()
  },

  refreshProviders: async () => {
    try {
      set({ providers: await window.api.listProviders() })
    } catch (e) {
      window.api.log('warn', `listProviders failed: ${(e as Error).message}`)
    }
  },

  // ---- Toasts ------------------------------------------------------------------
  pushToast: (message) => {
    const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    set((s) => ({ toasts: [...s.toasts, { id, message }] }))
    setTimeout(() => get().dismissToast(id), 6000)
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  // ---- Activity + keyboard navigation ---------------------------------------------
  clearAttention: (id) =>
    set((s) => {
      if (!(id in s.attention)) return {}
      const attention = { ...s.attention }
      delete attention[id]
      return { attention }
    }),

  orderedSessionIds: () => {
    const s = get()
    const buckets: (string | null)[] = [null, ...(s.settings?.groups ?? []).map((g) => g.id)]
    const out: string[] = []
    for (const b of buckets) {
      for (const x of s.sessions) if ((s.sessionGroupId[x.id] ?? null) === b) out.push(x.id)
    }
    // Sessions filed under a group that no longer exists still need a slot.
    for (const x of s.sessions) if (!out.includes(x.id)) out.push(x.id)
    return out
  },

  activateRelative: (delta) => {
    const s = get()
    const order = s.orderedSessionIds()
    if (order.length === 0) return
    const at = s.activeId ? order.indexOf(s.activeId) : -1
    const next = at === -1 ? 0 : (at + delta + order.length) % order.length
    s.setActive(order[next])
  },

  activateNth: (n) => {
    const order = get().orderedSessionIds()
    const id = order[n - 1]
    if (id) get().setActive(id)
  },

  closeActiveSession: () => {
    const { activeId, view } = get()
    if (view === 'terminal' && activeId) get().closeSession(activeId)
  },

  restartSession: async (id) => {
    const info = await window.api.restartSession(id)
    if (info) get().applyStatus(info)
  },

  setTerminalFontSize: async (size) => {
    const clamped = Math.min(TERMINAL_FONT_SIZE_MAX, Math.max(TERMINAL_FONT_SIZE_MIN, Math.round(size)))
    if (clamped === get().terminalFontSize) return
    // Apply immediately so zooming feels instant; the settings write catches up.
    set({ terminalFontSize: clamped })
    const settings = await window.api.updateSettings({ terminalFontSize: clamped })
    set({ settings })
  },

  setTerminalFontFamily: async (family) => {
    const settings = await window.api.updateSettings({ terminalFontFamily: family })
    set({ settings })
  },

  setTerminalTheme: async (theme) => {
    const settings = await window.api.updateSettings({ terminalTheme: theme })
    set({ settings })
  },

  setBackgroundImage: async (imagePath) => {
    const settings = await window.api.updateSettings({ backgroundImage: imagePath })
    set({ settings })
    if (!imagePath.trim()) {
      set({ backgroundImageUrl: null })
      return
    }
    const url = (await window.api.readBackgroundImage?.(imagePath)) ?? null
    set({ backgroundImageUrl: url })
    if (!url) get().pushToast('無法讀取背景圖片（僅支援 10MB 以內的 PNG/JPG/WebP/GIF）')
  },

  setBackgroundOpacity: async (opacity) => {
    const clamped = Math.round(Math.min(BACKGROUND_OPACITY_MAX, Math.max(BACKGROUND_OPACITY_MIN, opacity)) * 100) / 100
    const settings = await window.api.updateSettings({ backgroundOpacity: clamped })
    set({ settings })
  },

  setBackgroundBlur: async (blur) => {
    const clamped = Math.min(BACKGROUND_BLUR_MAX, Math.max(BACKGROUND_BLUR_MIN, Math.round(blur)))
    const settings = await window.api.updateSettings({ backgroundBlur: clamped })
    set({ settings })
  },

  requestSearch: () => set((s) => ({ searchRequest: s.searchRequest + 1 })),

  setCloseToTray: async (enabled) => {
    const settings = await window.api.updateSettings({ closeToTray: enabled })
    set({ settings })
  },

  setAgentBridge: async (enabled) => {
    const settings = await window.api.updateSettings({ agentBridge: enabled })
    set({ settings })
  },

  setAutoApprove: async (provider, enabled) => {
    const settings = await window.api.updateSettings({ autoApprove: { [provider]: enabled } })
    set({ settings })
  },

  setLanEnabled: async (enabled) => {
    const settings = await window.api.updateSettings({ lanEnabled: enabled })
    set({ settings })
  },

  setLanDeviceName: async (name) => {
    const settings = await window.api.updateSettings({ lanDeviceName: name })
    set({ settings })
  },

  setLinkEnabled: async (enabled) => {
    const settings = await window.api.updateSettings({ linkEnabled: enabled })
    set({ settings })
  },

  setLanInterface: async (address) => {
    const settings = await window.api.updateSettings({ lanInterface: address })
    set({ settings })
  },

  setNotifyOnAttention: async (enabled) => {
    const settings = await window.api.updateSettings({ notifyOnAttention: enabled })
    set({ settings })
  },

  // ---- Setup wizard, palette, sidebar ----------------------------------------------
  openSetup: () => set({ setupOpen: true, paletteOpen: false }),

  closeSetup: async () => {
    setupDismissed = true
    set({ setupOpen: false })
    if (get().settings?.setupCompleted) return
    try {
      set({ settings: await window.api.updateSettings({ setupCompleted: true }) })
    } catch (e) {
      window.api.log('warn', `setupCompleted not saved: ${(e as Error).message}`)
    }
  },

  setPaletteOpen: (open) => set({ paletteOpen: open }),

  setSidebarWidth: async (width, persist) => {
    const w = Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)))
    set({ sidebarWidth: w })
    // Saved once on release, not on every mousemove of the drag.
    if (persist) set({ settings: await window.api.updateSettings({ sidebarWidth: w }) })
  },

  toggleSidebar: async () => {
    const next = !get().sidebarCollapsed
    set({ sidebarCollapsed: next })
    set({ settings: await window.api.updateSettings({ sidebarCollapsed: next }) })
  },

  reorderGroup: async (dragId, targetId, position) => {
    const groups = moveById(get().settings?.groups ?? [], dragId, targetId, position)
    if (!groups) return
    // Show the new order at once; the settings write catches up.
    set((s) => (s.settings ? { settings: { ...s.settings, groups } } : {}))
    set({ settings: await window.api.updateSettings({ groups }) })
  },

  setSessionModel: async (id, model) => {
    const info = await window.api.setSessionModel(id, model.trim())
    if (info) get().applyStatus(info)
  },

  switchSessionAccount: async (id, accountId) => {
    const info = await window.api.switchSessionAccount(id, accountId)
    if (!info) return
    get().applyStatus(info)
    set((s) => ({ sessionAccountId: { ...s.sessionAccountId, [id]: accountId ?? 'default' } }))
    get().persistSnapshot()
  },

  // ---- Updates -------------------------------------------------------------------
  setCheckUpdatesOnLaunch: async (enabled) => {
    const settings = await window.api.updateSettings({ checkUpdatesOnLaunch: enabled })
    set({ settings })
  },

  checkForUpdate: async () => {
    const result = await window.api.checkForUpdate()
    set({ update: result })
  },

  installUpdate: async () => {
    set({ installingUpdate: true })
    try {
      await window.api.installUpdate()
      // On success the app is quitting; nothing more to render.
    } catch (e) {
      set({ installingUpdate: false })
      get().pushToast(`無法安裝更新：${(e as Error).message ?? e}`)
    }
  }
}
})
