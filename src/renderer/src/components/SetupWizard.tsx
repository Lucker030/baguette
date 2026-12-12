import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type {
  LaunchAtLoginState,
  McpCli,
  Provider,
  SetupAuthReport,
  SetupEnvReport,
  SetupMcpReport,
  SetupToolStatus
} from '@shared/types'
import { MCP_CLIS } from '@shared/types'
import { useApp } from '../store/sessions'
import { PROVIDER_UI } from '../providerUi'

// First-run wizard (also reachable from 設定, the empty screen and Ctrl+K):
// 1 環境檢測與一鍵安裝 → 2 CLI 登入 → 3 基本環境 → 4 AI 互控 (MCP).
// Installs and sign-ins happen in ordinary visible tabs, so the user sees
// the real output and errors; the wizard shrinks to a pill meanwhile and
// comes back with one click. 略過 and 完成 both mark setup as done.

const STEPS = ['環境檢測', 'CLI 登入', '基本環境', 'AI 互控'] as const

const BTN =
  'rounded-md border border-line px-3 py-1.5 text-xs text-txt-dim hover:bg-bg-hover hover:text-txt-base disabled:cursor-not-allowed disabled:opacity-40'
const PRIMARY =
  'rounded-md bg-copilot px-4 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50'

const CLI_PROVIDERS: Provider[] = ['claude', 'codex', 'copilot', 'antigravity']
const MCP_LABEL: Record<McpCli, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' }

function errorText(e: unknown): string {
  const msg = (e as Error)?.message ?? String(e)
  // ipcRenderer.invoke prefixes "Error invoking remote method '…': Error: ".
  return msg.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

function Badge({ tone, children }: { tone: 'ok' | 'warn' | 'dim'; children: ReactNode }): JSX.Element {
  const cls =
    tone === 'ok' ? 'bg-green-500/15 text-green-400' : tone === 'warn' ? 'bg-amber-500/15 text-amber-300' : 'bg-bg-elev text-txt-dim'
  return <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] ${cls}`}>{children}</span>
}

function Check(props: { label: string; hint: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void }): JSX.Element {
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

export function SetupWizard(): JSX.Element {
  const {
    settings,
    closeSetup,
    createSession,
    pushToast,
    refreshProviders,
    saveDefaultCwd,
    addGroup,
    setCloseToTray,
    setRestoreTabs,
    setAutoApprove,
    setAgentBridge
  } = useApp()
  const [step, setStep] = useState(0)
  const [minimized, setMinimized] = useState(false)
  const [error, setError] = useState('')

  const [env, setEnv] = useState<SetupEnvReport | null>(null)
  const [envBusy, setEnvBusy] = useState(false)
  const [auth, setAuth] = useState<SetupAuthReport | null>(null)
  const [authBusy, setAuthBusy] = useState(false)
  const [mcp, setMcp] = useState<SetupMcpReport | null>(null)
  const [mcpBusy, setMcpBusy] = useState<McpCli | 'all' | 'check' | null>(null)

  const [cwd, setCwd] = useState(settings?.defaultCwd ?? '')
  const [groupName, setGroupName] = useState('')
  const [launchAtLogin, setLaunchAtLogin] = useState<LaunchAtLoginState>({ supported: false, enabled: false })

  const fail = useCallback((what: string, e: unknown): void => {
    const msg = errorText(e)
    setError(`${what}：${msg}`)
    window.api.log('warn', `setup wizard: ${what}: ${msg}`)
  }, [])

  const checkEnv = useCallback(async (): Promise<void> => {
    setEnvBusy(true)
    setError('')
    try {
      setEnv(await window.api.setupCheckEnv())
      // The wizard's answer is fresher than the store's; keep 新開 CLI in step.
      await refreshProviders()
    } catch (e) {
      fail('環境檢測失敗', e)
    } finally {
      setEnvBusy(false)
    }
  }, [fail, refreshProviders])

  const checkAuth = useCallback(async (): Promise<void> => {
    setAuthBusy(true)
    setError('')
    try {
      setAuth(await window.api.setupCheckAuth())
    } catch (e) {
      fail('登入狀態檢查失敗', e)
    } finally {
      setAuthBusy(false)
    }
  }, [fail])

  const checkMcp = useCallback(async (): Promise<void> => {
    setMcpBusy('check')
    setError('')
    try {
      setMcp(await window.api.setupCheckMcp())
    } catch (e) {
      fail('MCP 狀態檢查失敗', e)
    } finally {
      setMcpBusy(null)
    }
  }, [fail])

  // Each step's check runs when the step is first shown.
  useEffect(() => {
    if (step === 0 && !env) void checkEnv()
    if (step === 1 && !auth) void checkAuth()
    if (step === 3 && !mcp) void checkMcp()
  }, [step, env, auth, mcp, checkEnv, checkAuth, checkMcp])

  useEffect(() => {
    void window.api.getLaunchAtLogin().then(setLaunchAtLogin)
  }, [])

  useEffect(() => {
    setCwd(settings?.defaultCwd ?? '')
  }, [settings?.defaultCwd])

  /** Type the official install command into a fresh, visible shell tab. */
  const install = async (tool: SetupToolStatus): Promise<void> => {
    if (!tool.install) return
    try {
      const info = await createSession('shell', { launch: { kind: 'new' }, name: `安裝 ${tool.label}` })
      // The shell needs a moment to draw its prompt; keys sent before that
      // can be dropped by PowerShell's line editor.
      window.setTimeout(() => window.api.writeSession(info.id, `${tool.install}\r`), 1500)
      setMinimized(true)
      pushToast(`正在分頁「安裝 ${tool.label}」執行安裝，完成後回到精靈按「重新偵測」。`)
    } catch (e) {
      fail(`無法開啟安裝分頁`, e)
    }
  }

  /** Open the CLI in a tab: an unsigned CLI starts its own sign-in. */
  const login = async (provider: Provider): Promise<void> => {
    try {
      await createSession(provider, { launch: { kind: 'new' }, autoOpenLoginUrl: provider === 'claude' })
      setMinimized(true)
      pushToast(`已開啟 ${PROVIDER_UI[provider].label} 分頁，照畫面登入後回到精靈按「重新檢查」。`)
    } catch (e) {
      fail('無法開啟登入分頁', e)
    }
  }

  const register = async (cli: McpCli): Promise<void> => {
    setMcpBusy(cli)
    setError('')
    try {
      setMcp(await window.api.setupRegisterMcp(cli))
    } catch (e) {
      fail(`${MCP_LABEL[cli]} 註冊失敗`, e)
    } finally {
      setMcpBusy(null)
    }
  }

  const registerAll = async (): Promise<void> => {
    setMcpBusy('all')
    setError('')
    const failed: string[] = []
    // One at a time: each CLI rewrites its own config file, and the last
    // status returned is the full picture.
    for (const cli of MCP_CLIS) {
      if (mcp?.[cli] !== 'missing') continue
      try {
        setMcp(await window.api.setupRegisterMcp(cli))
      } catch (e) {
        failed.push(`${MCP_LABEL[cli]}：${errorText(e)}`)
      }
    }
    if (failed.length) {
      setError(failed.join('\n'))
      window.api.log('warn', `setup wizard: register all: ${failed.join(' | ')}`)
    }
    setMcpBusy(null)
  }

  if (minimized) {
    return (
      <button
        onClick={() => setMinimized(false)}
        className="fixed bottom-4 right-4 z-40 rounded-full border border-copilot/60 bg-bg-panel px-4 py-2 text-xs text-txt-base shadow-lg hover:bg-bg-hover"
        title="回到初始化設定精靈"
      >
        ⚙ 回到初始化設定精靈（{STEPS[step]}）
      </button>
    )
  }

  const installed = (p: Provider): boolean =>
    env ? (env.tools.find((t) => t.id === p)?.available ?? false) : false

  const toolRow = (t: SetupToolStatus): JSX.Element => (
    <li key={t.id} className="flex items-center gap-3 rounded-md border border-line px-3 py-2">
      <span className="w-36 shrink-0 text-sm">{t.label}</span>
      {t.available ? (
        <Badge tone="ok">{t.version ?? '已安裝'}</Badge>
      ) : (
        <Badge tone="warn">未安裝</Badge>
      )}
      {t.runtime === 'wsl' && <Badge tone="dim">WSL</Badge>}
      <span className="min-w-0 flex-1 truncate text-[11px] text-txt-dim" title={t.available ? t.command : t.install ?? t.installHint}>
        {t.available ? t.command : (t.install ?? t.installHint)}
      </span>
      {!t.available && t.install && (
        <button className={BTN} onClick={() => void install(t)} title={`在 Shell 分頁執行：${t.install}`}>
          安裝
        </button>
      )}
    </li>
  )

  const body = (): JSX.Element => {
    switch (step) {
      case 0:
        return (
          <div className="space-y-4">
            <p className="text-xs text-txt-dim">
              「安裝」會開一個 Shell 分頁執行官方安裝指令，你可以看到進度和錯誤。Codex、Copilot 要先有 Node.js（npm）；Claude Code、Antigravity 用官方安裝程式，不需要 Node.js。裝完不必重開 baguette，按「重新偵測」即可。
            </p>
            {!env ? (
              <p className="text-sm text-txt-dim">偵測中…（第一次可能要等 WSL 啟動）</p>
            ) : (
              <>
                <h3 className="text-xs font-semibold text-txt-dim">基本工具</h3>
                <ul className="space-y-1.5">{env.tools.filter((t) => t.kind === 'base').map(toolRow)}</ul>
                <h3 className="text-xs font-semibold text-txt-dim">AI CLI</h3>
                <ul className="space-y-1.5">{env.tools.filter((t) => t.kind === 'cli').map(toolRow)}</ul>
              </>
            )}
            <button className={BTN} disabled={envBusy} onClick={() => void checkEnv()}>
              {envBusy ? '偵測中…' : '重新偵測'}
            </button>
          </div>
        )
      case 1:
        return (
          <div className="space-y-4">
            <p className="text-xs text-txt-dim">
              「登入」會開一個該 CLI 的分頁，照畫面完成登入（Claude 會自動開瀏覽器）。Copilot、Antigravity 沒有可查詢的登入狀態：按「登入」開分頁，第一次執行會自己帶你登入（Antigravity 會開瀏覽器登 Google 帳號），看到輸入框就是登好了。
            </p>
            <ul className="space-y-1.5">
              {CLI_PROVIDERS.map((p) => {
                const state = auth?.[p as keyof SetupAuthReport]
                const has = installed(p)
                return (
                  <li key={p} className="flex items-center gap-3 rounded-md border border-line px-3 py-2">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: PROVIDER_UI[p].color }} />
                    <span className="w-28 shrink-0 text-sm">{PROVIDER_UI[p].label}</span>
                    {!has ? (
                      <Badge tone="dim">未安裝</Badge>
                    ) : authBusy && !auth ? (
                      <Badge tone="dim">檢查中…</Badge>
                    ) : state === 'ok' ? (
                      <Badge tone="ok">已登入</Badge>
                    ) : state === 'needsLogin' ? (
                      <Badge tone="warn">需要登入</Badge>
                    ) : (
                      <Badge tone="dim">未知</Badge>
                    )}
                    <span className="flex-1" />
                    {has && (
                      <button className={BTN} onClick={() => void login(p)}>
                        登入
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
            <button className={BTN} disabled={authBusy} onClick={() => void checkAuth()}>
              {authBusy ? '檢查中…' : '重新檢查'}
            </button>
          </div>
        )
      case 2:
        return (
          <div className="space-y-5">
            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-txt-dim">預設工作目錄</h3>
              <div className="flex gap-2">
                <input
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                  className="flex-1 rounded-md border border-line bg-bg-base px-3 py-1.5 text-sm outline-none focus:border-copilot"
                />
                <button
                  className={BTN}
                  onClick={() =>
                    void window.api.pickDirectory().then((dir) => {
                      if (dir) setCwd(dir)
                    })
                  }
                >
                  瀏覽…
                </button>
                <button
                  className={BTN}
                  disabled={!cwd.trim() || cwd.trim() === settings?.defaultCwd}
                  onClick={() => void saveDefaultCwd(cwd.trim()).catch((e: unknown) => fail('無法儲存目錄', e))}
                >
                  儲存
                </button>
              </div>
            </div>
            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-txt-dim">第一個群組（可略過）</h3>
              <div className="flex gap-2">
                <input
                  value={groupName}
                  onChange={(e) => setGroupName(e.target.value)}
                  placeholder="例如：工作、科研"
                  className="flex-1 rounded-md border border-line bg-bg-base px-3 py-1.5 text-sm outline-none focus:border-copilot"
                />
                <button
                  className={BTN}
                  disabled={!groupName.trim()}
                  onClick={() =>
                    void addGroup(groupName, 'default')
                      .then(() => {
                        pushToast(`已建立群組「${groupName.trim()}」`)
                        setGroupName('')
                      })
                      .catch((e: unknown) => fail('無法建立群組', e))
                  }
                >
                  建立
                </button>
              </div>
            </div>
            <div className="space-y-2.5">
              <h3 className="text-xs font-semibold text-txt-dim">偏好</h3>
              <Check
                label="關閉視窗時縮到系統匣"
                hint="按 ✕ 只收起視窗，session 繼續跑。"
                checked={settings?.closeToTray ?? true}
                onChange={(v) => void setCloseToTray(v)}
              />
              <Check
                label="啟動時還原上次的分頁"
                hint="重開 App 時開回上次的 AI 分頁並續聊。"
                checked={settings?.restoreTabs ?? true}
                onChange={(v) => void setRestoreTabs(v)}
              />
              <Check
                label="Antigravity：自動允許所有權限"
                hint="新開的 Antigravity 分頁不再逐一詢問（--mode auto，toolPermission=always-proceed）。"
                checked={settings?.autoApprove?.antigravity ?? false}
                onChange={(v) => void setAutoApprove('antigravity', v)}
              />
              <Check
                label="開機時自動啟動"
                hint={launchAtLogin.supported ? '寫入 Windows 的啟動設定。' : '只有安裝版可用。'}
                checked={launchAtLogin.enabled}
                disabled={!launchAtLogin.supported}
                onChange={(v) => void window.api.setLaunchAtLogin(v).then(setLaunchAtLogin)}
              />
            </div>
          </div>
        )
      default:
        return (
          <div className="space-y-4">
            <Check
              label="允許 AI 開分頁跟其他 AI 對話（agent bridge）"
              hint="MCP server 透過這個本機介面操作分頁，關掉的話 MCP 工具都無法使用。"
              checked={settings?.agentBridge ?? true}
              onChange={(v) => void setAgentBridge(v)}
            />
            <p className="text-xs text-txt-dim">
              註冊後，該 CLI 就有 baguette_* 工具：開分頁、跟其他 AI 對話、管理分頁與群組。註冊在目前選用的帳號下。
            </p>
            <ul className="space-y-1.5">
              {MCP_CLIS.map((cli) => {
                const state = mcp?.[cli]
                return (
                  <li key={cli} className="flex items-center gap-3 rounded-md border border-line px-3 py-2">
                    <span className="w-32 shrink-0 text-sm">{MCP_LABEL[cli]}</span>
                    {!mcp ? (
                      <Badge tone="dim">檢查中…</Badge>
                    ) : state === 'registered' ? (
                      <Badge tone="ok">已註冊</Badge>
                    ) : state === 'missing' ? (
                      <Badge tone="warn">未註冊</Badge>
                    ) : (
                      <Badge tone="dim">未安裝</Badge>
                    )}
                    <span className="flex-1" />
                    {state !== 'unavailable' && mcp && (
                      <button className={BTN} disabled={mcpBusy !== null} onClick={() => void register(cli)}>
                        {mcpBusy === cli ? '註冊中…' : state === 'registered' ? '重新註冊' : '註冊'}
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
            <div className="flex gap-2">
              <button
                className={BTN}
                disabled={mcpBusy !== null || !mcp || !MCP_CLIS.some((c) => mcp[c] === 'missing')}
                onClick={() => void registerAll()}
              >
                {mcpBusy === 'all' ? '註冊中…' : '全部註冊'}
              </button>
              <button className={BTN} disabled={mcpBusy !== null} onClick={() => void checkMcp()}>
                {mcpBusy === 'check' ? '檢查中…' : '重新檢查'}
              </button>
            </div>
          </div>
        )
    }
  }

  const last = step === STEPS.length - 1
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-6" role="dialog" aria-label="初始化設定精靈">
      <div className="flex max-h-full w-full max-w-2xl flex-col rounded-xl border border-line bg-bg-panel shadow-2xl">
        <div className="flex items-center gap-3 border-b border-line px-5 py-3">
          <span className="text-sm font-semibold">初始化設定精靈</span>
          <ol className="flex flex-1 items-center gap-1 text-[11px]">
            {STEPS.map((label, i) => (
              <li key={label}>
                <button
                  onClick={() => setStep(i)}
                  className={`rounded px-2 py-0.5 ${i === step ? 'bg-copilot/20 text-copilot' : 'text-txt-dim hover:text-txt-base'}`}
                >
                  {i + 1}. {label}
                </button>
              </li>
            ))}
          </ol>
          <button className="text-xs text-txt-dim hover:text-txt-base" onClick={() => setMinimized(true)} title="先縮小，稍後回來">
            ▁
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{body()}</div>
        {error && (
          <div className="whitespace-pre-wrap border-t border-red-500/30 bg-red-500/10 px-5 py-2 text-xs text-red-300">{error}</div>
        )}
        <div className="flex items-center gap-2 border-t border-line px-5 py-3">
          <button className={BTN} onClick={() => void closeSetup()} title="之後可以從 設定 或 Ctrl+K 重新開啟">
            略過
          </button>
          <span className="flex-1" />
          <button className={BTN} disabled={step === 0} onClick={() => setStep((s) => s - 1)}>
            上一步
          </button>
          {last ? (
            <button className={PRIMARY} onClick={() => void closeSetup()}>
              完成
            </button>
          ) : (
            <button className={PRIMARY} onClick={() => setStep((s) => s + 1)}>
              下一步
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
