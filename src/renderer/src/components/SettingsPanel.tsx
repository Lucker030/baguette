import { useEffect, useState, type ReactNode } from 'react'
import type { AppPaths, LaunchAtLoginState, PersistedTab, SessionImportResult, TerminalTheme } from '@shared/types'
import {
  BACKGROUND_BLUR_DEFAULT,
  BACKGROUND_BLUR_MAX,
  BACKGROUND_BLUR_MIN,
  BACKGROUND_OPACITY_DEFAULT,
  BACKGROUND_OPACITY_MAX,
  BACKGROUND_OPACITY_MIN,
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN
} from '@shared/types'
import { useApp } from '../store/sessions'
import { SHORTCUTS } from '../shortcuts'
import { LibraryHeader } from './LibraryHeader'
import { AccountsManager } from './AccountsManager'
import { RuntimeSettings } from './RuntimeSettings'

const BTN =
  'rounded-md border border-line px-3 py-1.5 text-xs text-txt-dim hover:bg-bg-hover hover:text-txt-base disabled:cursor-not-allowed disabled:opacity-40'

type SettingsTab = 'general' | 'cli' | 'sync' | 'system'

const TABS: { id: SettingsTab; label: string }[] = [
  { id: 'general', label: '一般與終端' },
  { id: 'cli', label: 'CLI 與帳號' },
  { id: 'sync', label: 'Session 同步' },
  { id: 'system', label: '系統與更新' }
]

const FONT_PRESETS = [
  { value: '', label: '內建預設（Cascadia Code）' },
  { value: 'Cascadia Code', label: 'Cascadia Code' },
  { value: 'JetBrains Mono', label: 'JetBrains Mono' },
  { value: 'Sarasa Mono TC', label: 'Sarasa Mono TC' },
  { value: 'Fira Code', label: 'Fira Code' },
  { value: 'Consolas', label: 'Consolas' }
]

const THEME_OPTIONS: { id: TerminalTheme; label: string; swatch: string }[] = [
  { id: 'github-dark', label: 'GitHub Dark', swatch: '#0d1117' },
  { id: 'tokyo-night', label: 'Tokyo Night', swatch: '#1a1b26' },
  { id: 'nord', label: 'Nord', swatch: '#2e3440' },
  { id: 'pure-black', label: '純黑', swatch: '#000000' }
]

/** One titled block of the settings page. */
function Section({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <section className="space-y-3 border-t border-line py-5 first:border-t-0 first:pt-0">
      <h2 className="text-sm font-medium">{title}</h2>
      {children}
    </section>
  )
}

/**
 * A checkbox row. The longer explanation lives in the tooltip rather than on
 * the page, so the page stays scannable.
 */
function Toggle(props: {
  label: string
  hint: string
  checked: boolean
  disabled?: boolean
  onChange: (v: boolean) => void
}): JSX.Element {
  return (
    <label title={props.hint} className={`flex items-center gap-3 ${props.disabled ? 'opacity-50' : 'cursor-pointer'}`}>
      <input
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.checked)}
        className="h-4 w-4 shrink-0 accent-copilot"
      />
      <span className="text-sm">{props.label}</span>
    </label>
  )
}

export function SettingsPanel(): JSX.Element {
  const {
    settings,
    saveDefaultCwd,
    pickNextCwd,
    setRestoreTabs,
    setCloseToTray,
    setAgentBridge,
    setAutoApprove,
    setNotifyOnAttention,
    terminalFontSize,
    setTerminalFontSize,
    setTerminalFontFamily,
    setTerminalTheme,
    setBackgroundImage,
    setBackgroundOpacity,
    setBackgroundBlur,
    update,
    installingUpdate,
    setCheckUpdatesOnLaunch,
    checkForUpdate,
    installUpdate,
    openSetup,
    createSession,
    pushToast
  } = useApp()

  const [tab, setTab] = useState<SettingsTab>('general')
  const [draft, setDraft] = useState(settings?.defaultCwd ?? '')
  const [saved, setSaved] = useState(false)
  const [fontDraft, setFontDraft] = useState(settings?.terminalFontFamily ?? '')
  const [paths, setPaths] = useState<AppPaths | null>(null)
  const [checking, setChecking] = useState(false)
  const [remapCwd, setRemapCwd] = useState(true)
  const [transferBusy, setTransferBusy] = useState(false)
  const [transferNote, setTransferNote] = useState('')
  const [importedTabs, setImportedTabs] = useState<PersistedTab[]>([])

  const runExport = async (): Promise<void> => {
    setTransferBusy(true)
    setTransferNote('')
    try {
      const r = await window.api.exportSessions()
      if (r.canceled) return
      const skipNote = r.skippedTranscripts ? `，略過 ${r.skippedTranscripts} 份（找不到或超過容量上限）` : ''
      setTransferNote(
        `已匯出 ${r.tabCount ?? 0} 個分頁、${r.groupCount ?? 0} 個群組、${r.transcriptCount ?? 0} 份 Claude 對話紀錄${skipNote}`
      )
    } catch (e) {
      pushToast(`匯出失敗：${(e as Error).message}`)
    } finally {
      setTransferBusy(false)
    }
  }

  const runImport = async (): Promise<void> => {
    setTransferBusy(true)
    setTransferNote('')
    try {
      const r: SessionImportResult = await window.api.importSessions({ remapMissingCwd: remapCwd, mode: 'merge' })
      if (r.canceled) return
      setImportedTabs(r.tabs ?? [])
      const remapNote = r.remappedCwds ? `（${r.remappedCwds} 個目錄改為本機預設目錄）` : ''
      setTransferNote(
        `已匯入 ${r.importedTabs ?? 0} 個分頁、${r.importedGroups ?? 0} 個群組、${r.importedTranscripts ?? 0} 份 Claude 對話紀錄${remapNote}`
      )
    } catch (e) {
      pushToast(`匯入失敗：${(e as Error).message}`)
    } finally {
      setTransferBusy(false)
    }
  }

  const openImported = async (): Promise<void> => {
    const tabs = importedTabs
    if (!tabs.length) return
    setTransferBusy(true)
    setImportedTabs([])
    try {
      for (const t of tabs) {
        try {
          await createSession(t.provider, {
            launch: t.claudeSessionId ? { kind: 'resume', sessionId: t.claudeSessionId } : { kind: 'continue' },
            cwd: t.cwd || undefined,
            groupId: t.groupId,
            name: t.name,
            accountId: t.accountId,
            model: t.model
          })
        } catch (e) {
          pushToast(`無法開啟匯入的分頁：${(e as Error).message}`)
        }
      }
    } finally {
      setTransferBusy(false)
    }
  }

  const runCheck = async (): Promise<void> => {
    setChecking(true)
    try {
      await checkForUpdate()
    } finally {
      setChecking(false)
    }
  }

  useEffect(() => {
    void window.api.getAppPaths().then(setPaths)
  }, [])

  const [launchAtLogin, setLaunchAtLoginState] = useState<LaunchAtLoginState>({
    supported: false,
    enabled: false
  })

  useEffect(() => {
    void window.api.getLaunchAtLogin().then(setLaunchAtLoginState)
  }, [])

  const toggleLaunchAtLogin = async (enabled: boolean): Promise<void> => {
    setLaunchAtLoginState(await window.api.setLaunchAtLogin(enabled))
  }

  useEffect(() => {
    setDraft(settings?.defaultCwd ?? '')
  }, [settings?.defaultCwd])

  useEffect(() => {
    setFontDraft(settings?.terminalFontFamily ?? '')
  }, [settings?.terminalFontFamily])

  const dirty = draft.trim() !== (settings?.defaultCwd ?? '')

  const save = async (): Promise<void> => {
    if (!dirty || !draft.trim()) return
    await saveDefaultCwd(draft.trim())
    setSaved(true)
    window.setTimeout(() => setSaved(false), 1500)
  }

  const browse = async (): Promise<void> => {
    await pickNextCwd()
    const latest = useApp.getState().nextCwd
    if (latest) setDraft(latest)
  }

  const pickBgImage = async (): Promise<void> => {
    const picked = await window.api.pickImage?.()
    if (picked) await setBackgroundImage(picked)
  }

  const updateStatus = update
    ? update.error
      ? update.error
      : update.latestVersion
        ? `有新版本 ${update.latestVersion}`
        : `已是最新（${new Date(update.checkedAt).toLocaleTimeString()}）`
    : ''

  const currentTheme = settings?.terminalTheme ?? 'github-dark'
  const currentFont = settings?.terminalFontFamily ?? ''
  const isPresetFont = FONT_PRESETS.some((p) => p.value === currentFont)
  const bgOpacity = settings?.backgroundOpacity ?? BACKGROUND_OPACITY_DEFAULT
  const bgBlur = settings?.backgroundBlur ?? BACKGROUND_BLUR_DEFAULT

  return (
    <div className="flex h-full flex-col">
      <LibraryHeader>
        <span className="text-sm font-medium">設定</span>
        <button onClick={openSetup} className={`ml-auto ${BTN}`} title="環境檢測、CLI 安裝與登入、MCP 註冊">
          重新執行初始化精靈
        </button>
      </LibraryHeader>

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        {/* Nav rail (left on wide, horizontal strip on narrow) */}
        <nav className="flex shrink-0 gap-1 overflow-x-auto border-b border-line bg-bg-panel/40 p-2 md:w-44 md:flex-col md:border-b-0 md:border-r md:p-3">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`shrink-0 rounded-md px-3 py-1.5 text-left text-xs transition-colors ${
                tab === t.id
                  ? 'bg-bg-elev font-medium text-txt-base'
                  : 'text-txt-dim hover:bg-bg-elev/60 hover:text-txt-base'
              }`}
            >
              {t.label}
            </button>
          ))}
        </nav>

        <div className="min-h-0 flex-1 overflow-y-auto p-6">
          <div className="max-w-2xl">
            {tab === 'general' && (
              <>
                <Section title="預設工作目錄">
                  <div className="flex gap-2">
                    <input
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && void save()}
                      title="新開的 session 從這裡啟動"
                      className="flex-1 rounded-md border border-line bg-bg-base px-3 py-2 text-sm outline-none focus:border-copilot"
                    />
                    <button onClick={() => void browse()} className={BTN}>
                      瀏覽…
                    </button>
                    <button
                      onClick={() => void save()}
                      disabled={!dirty}
                      className={`rounded-md px-4 py-1.5 text-xs font-medium ${
                        dirty ? 'bg-copilot text-white hover:opacity-90' : 'cursor-not-allowed bg-bg-panel text-txt-dim'
                      }`}
                    >
                      {saved ? '已儲存 ✓' : '儲存'}
                    </button>
                  </div>
                </Section>

                <Section title="一般">
                  <Toggle
                    label="啟動時還原上次的分頁"
                    hint="重開 App 時開回上次的 Claude／Codex／Antigravity 分頁並續聊；Shell 分頁不還原。"
                    checked={settings?.restoreTabs ?? true}
                    onChange={(v) => void setRestoreTabs(v)}
                  />
                  <Toggle
                    label="關閉視窗時縮到系統匣"
                    hint="按 ✕ 只收起視窗，session 繼續跑；要結束請用系統匣選單的「結束」。"
                    checked={settings?.closeToTray ?? true}
                    onChange={(v) => void setCloseToTray(v)}
                  />
                  <Toggle
                    label="背景分頁需要你時通知"
                    hint="沒在看的分頁跑完、等確認或響鈴時，跳 Windows 通知並閃工作列。"
                    checked={settings?.notifyOnAttention ?? true}
                    onChange={(v) => void setNotifyOnAttention(v)}
                  />
                  <Toggle
                    label="允許 AI 開分頁跟其他 AI 對話"
                    hint="開一個本機介面（只限這台電腦、需要 token），讓 AI 開分頁（預設唯讀，放在你目前選的群組）並在裡面打字，你可以在旁邊看。AI 也能讀寫、改名、移動所有分頁，切換模型與帳號，管理群組。"
                    checked={settings?.agentBridge ?? true}
                    onChange={(v) => void setAgentBridge(v)}
                  />
                  <Toggle
                    label="Antigravity：自動允許所有權限"
                    hint="新開的 Antigravity 分頁不再逐一詢問，改檔、執行指令、工作區外存取與計畫審查都直接做。AI 開的唯讀分頁不受影響。已開的分頁要重開才會套用。"
                    checked={settings?.autoApprove?.antigravity ?? false}
                    onChange={(v) => void setAutoApprove('antigravity', v)}
                  />
                  <Toggle
                    label="開機時自動啟動"
                    hint={
                      launchAtLogin.supported
                        ? '直接讀寫 Windows 的啟動設定，在系統裡改掉這裡也會跟著變。'
                        : '只有安裝版可用，開發版無法設定。'
                    }
                    checked={launchAtLogin.enabled}
                    disabled={!launchAtLogin.supported}
                    onChange={(v) => void toggleLaunchAtLogin(v)}
                  />
                </Section>

                <Section title="終端字體與外觀">
                  <div className="flex items-center gap-2" title="也可在終端裡用 Ctrl+= / Ctrl+- 調整，Ctrl+0 回預設">
                    <span className="w-20 text-sm text-txt-dim">字體大小</span>
                    <button
                      onClick={() => void setTerminalFontSize(terminalFontSize - 1)}
                      disabled={terminalFontSize <= TERMINAL_FONT_SIZE_MIN}
                      className={BTN}
                    >
                      −
                    </button>
                    <span className="w-12 text-center font-mono text-sm tabular-nums">{terminalFontSize}px</span>
                    <button
                      onClick={() => void setTerminalFontSize(terminalFontSize + 1)}
                      disabled={terminalFontSize >= TERMINAL_FONT_SIZE_MAX}
                      className={BTN}
                    >
                      +
                    </button>
                    {terminalFontSize !== TERMINAL_FONT_SIZE_DEFAULT && (
                      <button
                        onClick={() => void setTerminalFontSize(TERMINAL_FONT_SIZE_DEFAULT)}
                        className="ml-1 text-xs text-txt-dim hover:text-txt-base hover:underline"
                      >
                        回預設
                      </button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <span className="w-20 text-sm text-txt-dim">終端字型</span>
                    <select
                      value={isPresetFont ? currentFont : '__custom__'}
                      onChange={(e) => {
                        const v = e.target.value
                        if (v !== '__custom__') {
                          setFontDraft(v)
                          void setTerminalFontFamily(v)
                        }
                      }}
                      className="rounded-md border border-line bg-bg-base px-2.5 py-1.5 text-xs text-txt-base outline-none focus:border-copilot"
                    >
                      {FONT_PRESETS.map((p) => (
                        <option key={p.value || 'default'} value={p.value}>
                          {p.label}
                        </option>
                      ))}
                      {!isPresetFont && <option value="__custom__">自訂（{currentFont}）</option>}
                    </select>
                    <input
                      value={fontDraft}
                      onChange={(e) => setFontDraft(e.target.value)}
                      onBlur={() => {
                        if (fontDraft.trim() !== currentFont) void setTerminalFontFamily(fontDraft.trim())
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void setTerminalFontFamily(fontDraft.trim())
                      }}
                      placeholder="輸入本機字型名稱，Enter 套用"
                      className="min-w-[180px] flex-1 rounded-md border border-line bg-bg-base px-2.5 py-1.5 text-xs text-txt-base outline-none focus:border-copilot"
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <span className="w-20 text-sm text-txt-dim">配色主題</span>
                    <div className="flex flex-wrap gap-1.5">
                      {THEME_OPTIONS.map((t) => (
                        <button
                          key={t.id}
                          onClick={() => void setTerminalTheme(t.id)}
                          className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs transition-colors ${
                            currentTheme === t.id
                              ? 'border-copilot bg-bg-hover text-txt-base'
                              : 'border-line text-txt-dim hover:bg-bg-elev hover:text-txt-base'
                          }`}
                        >
                          <span
                            className="h-3 w-3 rounded-sm border border-white/20"
                            style={{ background: t.swatch }}
                          />
                          {t.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-2 pt-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="w-20 text-sm text-txt-dim">背景圖片</span>
                      <button onClick={() => void pickBgImage()} className={BTN}>
                        選擇圖片…
                      </button>
                      {settings?.backgroundImage && (
                        <button onClick={() => void setBackgroundImage('')} className={BTN}>
                          清除圖片
                        </button>
                      )}
                      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-txt-dim" title={settings?.backgroundImage}>
                        {settings?.backgroundImage || '未設定（使用純色主題）'}
                      </span>
                    </div>

                    {settings?.backgroundImage && (
                      <div className="space-y-2 pl-22">
                        <label className="flex items-center gap-3 text-xs text-txt-dim">
                          <span className="w-20">不透明度</span>
                          <input
                            type="range"
                            min={BACKGROUND_OPACITY_MIN}
                            max={BACKGROUND_OPACITY_MAX}
                            step={0.05}
                            value={bgOpacity}
                            onChange={(e) => void setBackgroundOpacity(Number(e.target.value))}
                            className="w-40 accent-copilot"
                          />
                          <span className="w-10 font-mono tabular-nums">{Math.round(bgOpacity * 100)}%</span>
                        </label>
                        <label className="flex items-center gap-3 text-xs text-txt-dim">
                          <span className="w-20">模糊度</span>
                          <input
                            type="range"
                            min={BACKGROUND_BLUR_MIN}
                            max={BACKGROUND_BLUR_MAX}
                            step={1}
                            value={bgBlur}
                            onChange={(e) => void setBackgroundBlur(Number(e.target.value))}
                            className="w-40 accent-copilot"
                          />
                          <span className="w-10 font-mono tabular-nums">{bgBlur}px</span>
                          {bgBlur !== BACKGROUND_BLUR_DEFAULT && (
                            <button
                              onClick={() => void setBackgroundBlur(BACKGROUND_BLUR_DEFAULT)}
                              className="text-[11px] hover:text-txt-base hover:underline"
                            >
                              重設
                            </button>
                          )}
                        </label>
                      </div>
                    )}
                  </div>

                  <details className="pt-1">
                    <summary className="cursor-pointer select-none text-sm text-txt-dim hover:text-txt-base">
                      快速鍵
                    </summary>
                    <table className="mt-2 w-full text-xs">
                      <tbody>
                        {SHORTCUTS.map((s) => (
                          <tr key={s.id} className="border-t border-line/60">
                            <td className="w-40 py-1.5 pr-3 font-mono text-txt-base">{s.keys}</td>
                            <td className="py-1.5 text-txt-dim">{s.label}</td>
                          </tr>
                        ))}
                        <tr className="border-t border-line/60">
                          <td className="py-1.5 pr-3 font-mono text-txt-base">Ctrl+V · 右鍵</td>
                          <td className="py-1.5 text-txt-dim">貼上（圖片會貼成暫存 PNG 路徑）</td>
                        </tr>
                        <tr className="border-t border-line/60">
                          <td className="py-1.5 pr-3 font-mono text-txt-base">拖放檔案</td>
                          <td className="py-1.5 text-txt-dim">打出檔案路徑</td>
                        </tr>
                      </tbody>
                    </table>
                  </details>
                </Section>
              </>
            )}

            {tab === 'cli' && (
              <>
                <Section title="CLI 執行環境">
                  <RuntimeSettings />
                </Section>

                <Section title="帳號">
                  <AccountsManager />
                </Section>
              </>
            )}

            {tab === 'sync' && (
              <Section title="Session 匯出與同步">
                <div className="flex flex-wrap items-center gap-2">
                  <button onClick={() => void runExport()} disabled={transferBusy} className={BTN}>
                    匯出 Sessions…
                  </button>
                  <button onClick={() => void runImport()} disabled={transferBusy} className={BTN}>
                    匯入 Sessions…
                  </button>
                  {importedTabs.length > 0 && (
                    <button
                      onClick={() => void openImported()}
                      disabled={transferBusy}
                      className="rounded-md bg-copilot px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                    >
                      立即開啟匯入的 {importedTabs.length} 個分頁
                    </button>
                  )}
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-txt-dim">
                  <input
                    type="checkbox"
                    checked={remapCwd}
                    onChange={(e) => setRemapCwd(e.target.checked)}
                    className="h-3.5 w-3.5 accent-copilot"
                  />
                  找不到原資料夾時改用本機預設工作目錄
                </label>
                {transferNote && <div className="text-xs text-txt-base">{transferNote}</div>}
                <p className="text-xs text-txt-dim">
                  會匯出群組、分頁設定與 Claude 對話紀錄（.jsonl）；Codex 與 Antigravity 會匯出分頁設定（對話紀錄仍存於各 CLI 本機目錄）。
                </p>
              </Section>
            )}

            {tab === 'system' && (
              <>
                <Section title="更新">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm text-txt-dim">
                      版本 <span className="font-mono text-txt-base">{paths?.version ?? '…'}</span>
                    </span>
                    <button onClick={() => void runCheck()} disabled={checking} className={BTN}>
                      {checking ? '檢查中…' : '檢查更新'}
                    </button>
                    {update?.latestVersion && (
                      <button
                        onClick={() => void installUpdate()}
                        disabled={installingUpdate}
                        title="會結束所有 session，重開後依「還原上次的分頁」接回"
                        className="rounded-md bg-copilot px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {installingUpdate ? '下載中…' : `安裝 ${update.latestVersion}`}
                      </button>
                    )}
                    <span className="text-xs text-txt-dim">{updateStatus}</span>
                    <button
                      onClick={() => void window.api.openReleasePage()}
                      className="ml-auto text-xs text-txt-dim hover:text-txt-base hover:underline"
                    >
                      GitHub Releases ↗
                    </button>
                  </div>
                  <Toggle
                    label="自動檢查更新"
                    hint="啟動後檢查一次，之後每 6 小時一次。"
                    checked={settings?.checkUpdatesOnLaunch ?? true}
                    onChange={(v) => void setCheckUpdatesOnLaunch(v)}
                  />
                </Section>

                <Section title="初始化精靈">
                  <div className="flex items-center gap-3">
                    <button onClick={openSetup} className={BTN}>
                      重新執行初始化精靈
                    </button>
                    <span className="text-xs text-txt-dim">重新檢測 CLI 安裝、登入狀態與 MCP 註冊。</span>
                  </div>
                </Section>

                <Section title="資料與 Log">
                  <div className="flex flex-wrap items-center gap-2">
                    <button onClick={() => void window.api.openAppPath('userData')} className={BTN}>
                      開啟資料夾
                    </button>
                    <button onClick={() => void window.api.openAppPath('logs')} className={BTN}>
                      開啟 log
                    </button>
                    <span className="min-w-0 truncate font-mono text-xs text-txt-dim" title={paths?.userData}>
                      {paths?.userData ?? '…'}
                    </span>
                  </div>
                </Section>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
