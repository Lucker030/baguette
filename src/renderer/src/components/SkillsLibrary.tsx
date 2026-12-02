import { useEffect, useMemo, useState } from 'react'
import type { SkillDetail, SkillInfo } from '@shared/types'
import { LibraryHeader } from './LibraryHeader'
import { useLoadable } from '../hooks/useLoadable'
import { useApp } from '../store/sessions'

const BTN =
  'rounded-md border border-line px-2.5 py-1.5 text-xs text-txt-dim hover:bg-bg-hover hover:text-txt-base disabled:cursor-not-allowed disabled:opacity-40'

function sourceBadge(source: string): { label: string; cls: string } {
  const s = source.toLowerCase()
  if (s.includes('.agents') || s.includes('共用') || s === 'shared') {
    return { label: '共用庫 (~/.agents/skills)', cls: 'bg-copilot/15 text-copilot' }
  }
  if (s.includes('.claude') || s === 'global' || s.includes('本機')) {
    return { label: '本機 (~/.claude)', cls: 'bg-emerald-500/15 text-emerald-300' }
  }
  return { label: '專案', cls: 'bg-amber-500/15 text-amber-300' }
}

export function SkillsLibrary(): JSX.Element {
  const { pushToast } = useApp()
  const { data: skills, loading, reload } = useLoadable<SkillInfo[]>(() => window.api.listSkills(), [])
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [distributing, setDistributing] = useState(false)

  // Detail & editor state
  const [detail, setDetail] = useState<SkillDetail | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draftContent, setDraftContent] = useState('')
  const [saving, setSaving] = useState(false)

  const submitNew = async (): Promise<void> => {
    const name = newName.trim()
    if (!name) return
    try {
      const created = await window.api.createSkill(name, newDesc.trim())
      setCreating(false)
      setNewName('')
      setNewDesc('')
      await reload()
      setSelected(created.id)
      pushToast(`已建立 skill「${created.name}」`)
    } catch (e) {
      pushToast(`建立失敗：${(e as Error).message}`)
    }
  }

  const handleDistribute = async (): Promise<void> => {
    setDistributing(true)
    try {
      const r = await window.api.distributeSkills?.()
      if (r) {
        const rem = r.removed.length ? `，移除 ${r.removed.length} 個舊副本` : ''
        pushToast(`已分發 ${r.distributed.length} 個 skill 到 ${r.targets} 個 CLI 資料夾${rem}`)
      }
    } catch (e) {
      pushToast(`分發失敗：${(e as Error).message}`)
    } finally {
      setDistributing(false)
    }
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return skills
    return skills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.source.toLowerCase().includes(q)
    )
  }, [skills, query])

  const active = filtered.find((s) => s.id === selected) ?? null

  useEffect(() => {
    setEditing(false)
    if (!active) {
      setDetail(null)
      return
    }
    let alive = true
    setLoadingDetail(true)
    void window.api
      .readSkill?.(active.path)
      .then((d) => {
        if (!alive) return
        setDetail(d)
        setDraftContent(d.content)
      })
      .catch((e: unknown) => {
        if (alive) {
          setDetail(null)
          pushToast(`無法讀取 skill：${(e as Error).message}`)
        }
      })
      .finally(() => {
        if (alive) setLoadingDetail(false)
      })
    return () => {
      alive = false
    }
  }, [active, pushToast])

  const handleSave = async (): Promise<void> => {
    if (!active) return
    setSaving(true)
    try {
      const updated = await window.api.saveSkill?.(active.path, draftContent)
      if (updated) {
        setDetail(updated)
        setEditing(false)
        await reload()
        pushToast('已儲存 SKILL.md 並重新分發')
      }
    } catch (e) {
      pushToast(`儲存失敗：${(e as Error).message}`)
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (): Promise<void> => {
    if (!active) return
    if (!window.confirm(`確定要刪除 skill「${active.name}」嗎？這會刪除整個資料夾並從各 CLI 移除分發副本。`)) return
    try {
      await window.api.deleteSkill?.(active.path)
      setSelected(null)
      setDetail(null)
      await reload()
      pushToast(`已刪除 skill「${active.name}」`)
    } catch (e) {
      pushToast(`刪除失敗：${(e as Error).message}`)
    }
  }

  return (
    <div className="flex h-full flex-col">
      <LibraryHeader>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜尋 skills…"
          className="flex-1 rounded-md border border-line bg-bg-base px-3 py-1.5 text-sm outline-none focus:border-copilot"
        />
        <span className="text-xs text-txt-dim">{filtered.length} 個</span>
        <button
          onClick={() => void handleDistribute()}
          disabled={distributing}
          className={BTN}
          title="把 ~/.agents/skills 分發到 Claude / Codex / Antigravity 的 skills 資料夾"
        >
          {distributing ? '分發中…' : '分發到各 CLI'}
        </button>
        <button
          onClick={() => setCreating(true)}
          className="rounded-md bg-copilot px-2.5 py-1.5 text-xs font-medium text-white hover:opacity-90"
          title="新增一個 skill"
        >
          ＋ 新增
        </button>
        <button onClick={() => void reload()} className={BTN} title="重新整理">
          ⟳
        </button>
      </LibraryHeader>

      {creating && (
        <div className="border-b border-line bg-bg-panel px-4 py-3">
          <div className="mb-2 text-sm font-medium">新增 Skill</div>
          <div className="space-y-2">
            <input
              autoFocus
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="名稱（例如 my-helper）"
              className="w-full rounded-md border border-line bg-bg-base px-3 py-1.5 text-sm outline-none focus:border-copilot"
            />
            <textarea
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              placeholder="描述：這個 skill 何時該被使用"
              rows={2}
              className="w-full resize-none rounded-md border border-line bg-bg-base px-3 py-1.5 text-sm outline-none focus:border-copilot"
            />
            <div className="flex items-center gap-2">
              <button
                onClick={() => void submitNew()}
                disabled={!newName.trim()}
                className={`rounded-md px-4 py-1.5 text-xs font-medium ${
                  newName.trim()
                    ? 'bg-copilot text-white hover:opacity-90'
                    : 'cursor-not-allowed bg-bg-base text-txt-dim'
                }`}
              >
                建立
              </button>
              <button
                onClick={() => {
                  setCreating(false)
                  setNewName('')
                  setNewDesc('')
                }}
                className={BTN}
              >
                取消
              </button>
              <span className="text-[11px] text-txt-dim">
                會建立在 <code>~/.agents/skills/</code> 下並自動分發到各 CLI
              </span>
            </div>
          </div>
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-[1fr_1.4fr]">
        {/* List */}
        <div className="min-h-0 overflow-y-auto border-r border-line p-2">
          {loading && <div className="p-4 text-sm text-txt-dim">載入中…</div>}
          {!loading && filtered.length === 0 && (
            <div className="p-4 text-sm text-txt-dim">
              找不到 skills。預期位置：<code>~/.agents/skills/</code>
            </div>
          )}
          <ul className="space-y-1">
            {filtered.map((s) => {
              const badge = sourceBadge(s.source)
              return (
                <li key={s.id}>
                  <button
                    onClick={() => setSelected(s.id)}
                    className={`w-full rounded-lg border px-3 py-2 text-left transition-colors ${
                      selected === s.id
                        ? 'border-copilot/60 bg-bg-hover'
                        : 'border-transparent hover:bg-bg-elev'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{s.name}</span>
                      <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${badge.cls}`}>{badge.label}</span>
                      {!s.hasSkillMd && (
                        <span className="shrink-0 rounded bg-yellow-500/15 px-1.5 text-[10px] text-yellow-400">
                          無 SKILL.md
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-xs text-txt-dim">
                      {s.description || '（無描述）'}
                    </div>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>

        {/* Detail */}
        <div className="flex min-h-0 flex-col overflow-y-auto p-5">
          {active ? (
            <div className="flex min-h-0 flex-1 flex-col space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="truncate text-base font-semibold">{active.name}</h2>
                    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${sourceBadge(active.source).cls}`}>
                      {sourceBadge(active.source).label}
                    </span>
                  </div>
                  <code className="mt-1 block break-all text-[11px] text-txt-dim">{active.path}</code>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {!editing && detail?.editable && (
                    <button
                      onClick={() => {
                        setDraftContent(detail.content)
                        setEditing(true)
                      }}
                      className={BTN}
                    >
                      編輯
                    </button>
                  )}
                  {editing && (
                    <>
                      <button
                        onClick={() => void handleSave()}
                        disabled={saving}
                        className="rounded-md bg-copilot px-2.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
                      >
                        {saving ? '儲存中…' : '儲存'}
                      </button>
                      <button
                        onClick={() => {
                          setEditing(false)
                          setDraftContent(detail?.content ?? '')
                        }}
                        className={BTN}
                      >
                        取消
                      </button>
                    </>
                  )}
                  <button onClick={() => void window.api.openDir?.(active.path)} className={BTN}>
                    開啟資料夾
                  </button>
                  {detail?.deletable && (
                    <button
                      onClick={() => void handleDelete()}
                      className="rounded-md border border-line px-2.5 py-1.5 text-xs text-txt-dim hover:border-red-500/50 hover:text-red-400"
                    >
                      刪除
                    </button>
                  )}
                </div>
              </div>

              <div className="flex min-h-0 flex-1 flex-col">
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-txt-dim">SKILL.md</div>
                {loadingDetail ? (
                  <div className="text-xs text-txt-dim">讀取中…</div>
                ) : editing ? (
                  <textarea
                    value={draftContent}
                    onChange={(e) => setDraftContent(e.target.value)}
                    className="min-h-[320px] flex-1 resize-y rounded-md border border-line bg-bg-base p-3 font-mono text-xs leading-relaxed text-txt-base outline-none focus:border-copilot"
                  />
                ) : (
                  <pre className="min-h-[240px] flex-1 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-bg-panel p-3 font-mono text-xs leading-relaxed text-txt-base">
                    {detail?.content || active.description || '（空內容）'}
                  </pre>
                )}
              </div>
            </div>
          ) : (
            <div className="grid h-full place-items-center text-sm text-txt-dim">
              選擇左側一個 skill 查看或編輯詳情
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
