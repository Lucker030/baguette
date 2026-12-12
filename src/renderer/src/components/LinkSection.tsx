import { useEffect, useState, type ReactNode } from 'react'
import type { LinkAccountOption, LinkDeviceView, LinkPairRequest, LinkState } from '@shared/types'
import { useApp } from '../store/sessions'
import { Toggle } from './Toggle'

// 節點連線 (baguette-link): Claude Code on other machines reaches chosen tabs
// here over MCP (main/link-*.ts, docs/link-protocol.md). Pair requests,
// paired devices with their per-account permissions, server status, and the
// LAN interface both this and 內網連線 listen on.

const BTN =
  'rounded-md border border-line px-3 py-1.5 text-xs text-txt-dim hover:bg-bg-hover hover:text-txt-base disabled:cursor-not-allowed disabled:opacity-40'
const BTN_PRIMARY = 'rounded-md bg-copilot px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40'
const BTN_DANGER = 'rounded-md border border-red-500/50 px-3 py-1.5 text-xs text-red-300 hover:bg-red-500/10'

function errorText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e)
  return m.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '')
}

function ago(ms: number, now: number): string {
  if (!ms) return '從未'
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 60) return `${s} 秒前`
  if (s < 3600) return `${Math.round(s / 60)} 分鐘前`
  if (s < 86400) return `${Math.round(s / 3600)} 小時前`
  return new Date(ms).toLocaleDateString()
}

const PROVIDER_LABEL: Record<string, string> = { claude: 'Claude', codex: 'Codex', copilot: 'Copilot', antigravity: 'Antigravity' }

function Box({ children, tone = 'base' }: { children: ReactNode; tone?: 'base' | 'warn' | 'err' }): JSX.Element {
  const cls =
    tone === 'err'
      ? 'border-red-500/40 bg-red-500/10 text-red-300'
      : tone === 'warn'
        ? 'border-amber-500/50 bg-amber-500/10'
        : 'border-line'
  return <div className={`rounded-md border px-3 py-2 text-xs ${cls}`}>{children}</div>
}

/** The LAN interface for 內網連線 and 節點連線 alike. */
export function InterfacePicker({ state }: { state: LinkState }): JSX.Element {
  const { setLanInterface } = useApp()
  const auto = state.interfaces[0]
  const missing = state.configured && !state.interfaces.some((i) => i.address === state.configured)
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-txt-dim">
      <span>監聽介面</span>
      <select
        value={state.configured}
        onChange={(e) => void setLanInterface(e.target.value)}
        className="rounded-md border border-line bg-bg-base px-2 py-1 text-xs text-txt-base outline-none focus:border-copilot"
        title="內網連線和節點連線只在這個介面上開放，不會出現在 Tailscale、Hyper-V 等其他網路"
      >
        <option value="">自動{auto ? `（${auto.address}）` : '（找不到內網位址）'}</option>
        {state.interfaces.map((i) => (
          <option key={i.address} value={i.address}>
            {i.address} · {i.name}
          </option>
        ))}
        {missing && <option value={state.configured}>{state.configured}（目前不存在）</option>}
      </select>
    </div>
  )
}

function PairRequestRow({ r, now }: { r: LinkPairRequest; now: number }): JSX.Element {
  const [err, setErr] = useState('')
  const act = (fn: () => Promise<unknown>): void => {
    setErr('')
    fn().catch((e: unknown) => setErr(errorText(e)))
  }
  const left = Math.max(0, Math.ceil(((r.state === 'code' ? r.expiresAt : (r.approveBy ?? 0)) - now) / 1000))
  return (
    <li>
      <Box tone={r.state === 'code' || r.state === 'awaiting_approval' ? 'warn' : 'base'}>
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm text-txt-base">{r.deviceName}</span>
          <span className="text-txt-dim">
            {r.ip} · 憑證 {r.clientFp.slice(0, 16)}
          </span>
          <span className="flex-1" />
          {r.state === 'code' && (
            <>
              <span className="text-txt-dim">在裝置上輸入</span>
              <span className="font-mono text-xl tracking-[0.3em] text-txt-base">{r.code}</span>
              <span className="text-txt-dim">{left} 秒</span>
              <button className={BTN} onClick={() => act(() => window.api.denyLinkPairing(r.id))}>
                拒絕
              </button>
            </>
          )}
          {r.state === 'awaiting_approval' && (
            <>
              <span>配對碼正確，要核准嗎？（{left} 秒）</span>
              <button className={BTN_PRIMARY} onClick={() => act(() => window.api.approveLinkPairing(r.id))}>
                核准
              </button>
              <button className={BTN} onClick={() => act(() => window.api.denyLinkPairing(r.id))}>
                拒絕
              </button>
            </>
          )}
          {r.state === 'approved' && <span className="text-green-400">已核准，等裝置取回</span>}
          {r.state === 'collected' && <span className="text-green-400">已配對</span>}
          {r.state === 'denied' && <span>已拒絕</span>}
          {r.state === 'expired' && <span>已過期</span>}
          {r.state === 'locked' && <span className="text-red-300">錯誤 {r.attempts} 次，已鎖住</span>}
        </div>
        {r.state === 'code' && r.attempts > 0 && <div className="mt-1 text-red-300">已錯 {r.attempts} 次（5 次鎖住）</div>}
        {err && <div className="mt-1 text-red-300">{err}</div>}
      </Box>
    </li>
  )
}

function DeviceRow({ d, accounts, now }: { d: LinkDeviceView; accounts: LinkAccountOption[]; now: number }): JSX.Element {
  const [err, setErr] = useState('')
  const [confirming, setConfirming] = useState(false)
  const allowed = new Set(d.allowed)
  const toggle = (key: string, on: boolean): void => {
    const next = new Set(allowed)
    if (on) next.add(key)
    else next.delete(key)
    setErr('')
    window.api.setLinkAllowed(d.id, [...next]).catch((e: unknown) => setErr(errorText(e)))
  }
  const byProvider = new Map<string, LinkAccountOption[]>()
  for (const a of accounts) byProvider.set(a.provider, [...(byProvider.get(a.provider) ?? []), a])
  const online = now - d.lastSeen < 120_000
  return (
    <li className="space-y-2 rounded-md border border-line px-3 py-2">
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <span className={`h-2 w-2 shrink-0 rounded-full ${online ? 'bg-green-500' : 'bg-txt-dim/40'}`} />
        <span className="text-sm">{d.name}</span>
        <span className="text-txt-dim">
          {d.lastIp || '—'} · 最後上線 {ago(d.lastSeen, now)} · 憑證 {d.fingerprint}
        </span>
        <span className="flex-1" />
        {confirming ? (
          <>
            <span className="text-txt-dim">撤銷後立即失效</span>
            <button
              className={BTN_DANGER}
              onClick={() => {
                setConfirming(false)
                window.api.revokeLinkDevice(d.id).catch((e: unknown) => setErr(errorText(e)))
              }}
            >
              確定撤銷
            </button>
            <button className={BTN} onClick={() => setConfirming(false)}>
              取消
            </button>
          </>
        ) : (
          <button className={BTN} onClick={() => setConfirming(true)}>
            撤銷
          </button>
        )}
      </div>
      <div className="space-y-1 text-xs">
        <div className="text-txt-dim">可以使用的帳號（預設全部關閉）：</div>
        {[...byProvider.entries()].map(([provider, list]) => (
          <div key={provider} className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="w-20 shrink-0 text-txt-dim">{PROVIDER_LABEL[provider] ?? provider}</span>
            {list.map((a) => (
              <label
                key={a.key}
                className={`flex items-center gap-1.5 ${a.locked ? 'cursor-not-allowed text-txt-dim' : 'cursor-pointer'}`}
                title={a.locked ? '此帳號在程式內被排除（link-policy.ts），無法勾選' : a.key}
              >
                <input
                  type="checkbox"
                  disabled={a.locked}
                  checked={!a.locked && allowed.has(a.key)}
                  onChange={(e) => toggle(a.key, e.target.checked)}
                />
                {a.label}
                {a.locked && ' 🔒'}
              </label>
            ))}
          </div>
        ))}
      </div>
      {err && <div className="text-xs text-red-300">{err}</div>}
    </li>
  )
}

export function LinkSection(): JSX.Element {
  const { settings, setLinkEnabled } = useApp()
  const [state, setState] = useState<LinkState | null>(null)
  const [now, setNow] = useState(Date.now())
  // Main's own view wins: it is what the server is actually doing, and the
  // store's settings copy can lag a change made elsewhere (another window, an
  // AI through the bridge).
  const enabled = state?.enabled ?? settings?.linkEnabled ?? false

  useEffect(() => {
    void window.api.getLinkState().then(setState)
    const off = window.api.onLinkChanged(setState)
    const t = setInterval(() => {
      setNow(Date.now())
      void window.api.getLinkState().then(setState)
    }, 1000)
    return () => {
      off()
      clearInterval(t)
    }
  }, [])

  if (!state) return <></>
  const st = state.status
  // Finished requests linger a minute in main (link-pairing.ts), then drop out.
  const open = state.requests

  return (
    <section className="space-y-3">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-medium">節點連線（baguette-link）</h2>
          <p className="mt-0.5 text-xs text-txt-dim">
            內網其他機器的 Claude Code 透過 MCP 叫這裡的分頁工作。每台裝置只看得到你勾選的帳號；競賽帳號永遠不開放。
          </p>
        </div>
        <Toggle on={enabled} onChange={(v) => void setLinkEnabled(v)} />
      </div>

      <InterfacePicker state={state} />

      {enabled && (
        <>
          {st.error && <Box tone="err">{st.error}</Box>}
          {st.running && (
            <div className="text-xs text-txt-dim">
              <span className="text-green-400">運作中</span> · https://{st.address}:{st.port} · 連線 {st.connections} · 指紋{' '}
              <span className="font-mono">{st.fingerprint.slice(0, 16)}</span>
            </div>
          )}
          <p className="text-xs text-txt-dim">
            在另一台執行 <code className="rounded bg-bg-hover px-1">baguette-link pair</code>，這裡會跳出配對碼。
          </p>

          {open.length > 0 && (
            <ul className="space-y-2">
              {open.map((r) => (
                <PairRequestRow key={r.id} r={r} now={now} />
              ))}
            </ul>
          )}

          {state.devices.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-txt-dim">已配對裝置</h3>
              <ul className="space-y-2">
                {state.devices.map((d) => (
                  <DeviceRow key={d.id} d={d} accounts={state.accounts} now={now} />
                ))}
              </ul>
            </div>
          )}

          {st.recent.length > 0 && (
            <div className="space-y-1">
              <h3 className="text-xs font-semibold text-txt-dim">最近呼叫</h3>
              <ul className="space-y-0.5 text-xs text-txt-dim">
                {st.recent.slice(0, 8).map((c, i) => (
                  <li key={i}>
                    {ago(c.at, now)} · {c.device} · {c.tool} · <span className={c.status === 'ok' ? 'text-green-400' : 'text-red-300'}>{c.status}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  )
}
