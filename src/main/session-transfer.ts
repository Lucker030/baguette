import { join } from 'node:path'
import type {
  AppSettings,
  PersistedTab,
  Provider,
  SessionGroup,
  SessionImportOptions,
  SessionSnapshot
} from '../shared/types'
import { MODEL_NAME_RE } from '../shared/types'

export const BUNDLE_VERSION = 1
export const DEFAULT_MAX_TRANSCRIPT_BYTES = 50 * 1024 * 1024
export const CLAUDE_SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/

const RESTORABLE_PROVIDERS = new Set<Provider>(['claude', 'codex', 'antigravity'])

export interface SessionTransferBundle {
  version: typeof BUNDLE_VERSION
  exportedAt: string
  sourceHost: string
  groups: SessionGroup[]
  tabs: PersistedTab[]
  claudeTranscripts: Record<string, { content: string }>
}

export async function buildSessionBundle(opts: {
  snapshot: SessionSnapshot
  groups: SessionGroup[]
  sourceHost: string
  resolveClaudeProjectDir: (cwd: string, accountId?: string) => Promise<string | null>
  readFile?: (filePath: string) => Promise<Buffer>
  maxTranscriptBytes?: number
  now?: () => string
}): Promise<{ bundle: SessionTransferBundle; transcriptCount: number; skippedTranscripts: number }> {
  const maxBytes = opts.maxTranscriptBytes ?? DEFAULT_MAX_TRANSCRIPT_BYTES
  const tabs: PersistedTab[] = (opts.snapshot.tabs ?? [])
    .filter((t) => t && RESTORABLE_PROVIDERS.has(t.provider))
    .map((t) => ({
      provider: t.provider,
      cwd: t.cwd || '',
      groupId: t.groupId ?? null,
      ...(t.name ? { name: t.name } : {}),
      ...(t.accountId ? { accountId: t.accountId } : {}),
      ...(t.claudeSessionId && CLAUDE_SESSION_ID_RE.test(t.claudeSessionId)
        ? { claudeSessionId: t.claudeSessionId }
        : {}),
      ...(t.model && MODEL_NAME_RE.test(t.model) ? { model: t.model } : {})
    }))

  const groups: SessionGroup[] = (opts.groups ?? [])
    .filter((g) => g && typeof g.id === 'string' && g.id && typeof g.name === 'string' && g.name)
    .map((g) => ({
      id: g.id,
      name: g.name,
      accountId: g.accountId || 'default'
    }))

  const claudeTranscripts: Record<string, { content: string }> = {}
  const seenIds = new Set<string>()
  let totalBytes = 0
  let transcriptCount = 0
  let skippedTranscripts = 0

  for (const tab of tabs) {
    if (tab.provider !== 'claude' || !tab.claudeSessionId) continue
    const sid = tab.claudeSessionId
    if (seenIds.has(sid)) continue
    seenIds.add(sid)

    if (!opts.readFile) {
      skippedTranscripts++
      continue
    }
    const dir = await opts.resolveClaudeProjectDir(tab.cwd, tab.accountId)
    if (!dir) {
      skippedTranscripts++
      continue
    }
    try {
      const bytes = await opts.readFile(join(dir, `${sid}.jsonl`))
      if (totalBytes + bytes.length > maxBytes) {
        skippedTranscripts++
        continue
      }
      totalBytes += bytes.length
      claudeTranscripts[sid] = { content: bytes.toString('utf8') }
      transcriptCount++
    } catch {
      skippedTranscripts++
    }
  }

  return {
    bundle: {
      version: BUNDLE_VERSION,
      exportedAt: opts.now ? opts.now() : new Date().toISOString(),
      sourceHost: opts.sourceHost,
      groups,
      tabs,
      claudeTranscripts
    },
    transcriptCount,
    skippedTranscripts
  }
}

export async function applySessionBundle(
  rawBundle: unknown,
  opts: {
    currentSnapshot: SessionSnapshot
    currentSettings: AppSettings
    defaultCwd: string
    importOptions?: SessionImportOptions
    dirExists?: (dir: string) => boolean
    resolveClaudeProjectDir: (cwd: string, accountId?: string) => Promise<string | null>
    fileExists?: (filePath: string) => boolean
    writeTranscript?: (filePath: string, content: string) => Promise<void>
  }
): Promise<{
  nextGroups: SessionGroup[]
  nextSnapshot: SessionSnapshot
  importedTabs: PersistedTab[]
  importedGroups: number
  importedTranscripts: number
  remappedCwds: number
}> {
  if (!rawBundle || typeof rawBundle !== 'object') {
    throw new Error('不是有效的 baguette session 匯出檔')
  }
  const b = rawBundle as Partial<SessionTransferBundle>
  if (b.version !== BUNDLE_VERSION || !Array.isArray(b.tabs)) {
    throw new Error('不支援的匯出檔版本或格式')
  }

  const remapMissing = opts.importOptions?.remapMissingCwd !== false
  const mode = opts.importOptions?.mode === 'replace' ? 'replace' : 'merge'
  const dirExists = opts.dirExists ?? (() => true)
  const fileExists = opts.fileExists ?? (() => false)

  const accountIds = new Set(opts.currentSettings.accounts.map((a) => a.id))
  const nextGroups: SessionGroup[] = [...opts.currentSettings.groups]
  const existingGroupIds = new Set(nextGroups.map((g) => g.id))
  const groupIdByName = new Map(nextGroups.map((g) => [g.name, g.id]))
  const groupMap = new Map<string, string>()
  let importedGroups = 0

  if (Array.isArray(b.groups)) {
    for (const raw of b.groups) {
      if (!raw || typeof raw !== 'object') continue
      const gid = typeof raw.id === 'string' ? raw.id.trim().slice(0, 64) : ''
      const gname = typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : ''
      if (!gid || !gname) continue
      if (existingGroupIds.has(gid)) {
        groupMap.set(gid, gid)
      } else if (groupIdByName.has(gname)) {
        groupMap.set(gid, groupIdByName.get(gname)!)
      } else {
        const acct =
          typeof raw.accountId === 'string' && (raw.accountId === 'default' || accountIds.has(raw.accountId))
            ? raw.accountId
            : 'default'
        nextGroups.push({ id: gid, name: gname, accountId: acct })
        existingGroupIds.add(gid)
        groupIdByName.set(gname, gid)
        groupMap.set(gid, gid)
        importedGroups++
      }
    }
  }

  const transcripts =
    b.claudeTranscripts && typeof b.claudeTranscripts === 'object' ? b.claudeTranscripts : {}

  const importedTabs: PersistedTab[] = []
  let importedTranscripts = 0
  let remappedCwds = 0
  const writtenIds = new Set<string>()

  for (const raw of b.tabs) {
    if (!raw || typeof raw !== 'object') continue
    if (!RESTORABLE_PROVIDERS.has(raw.provider as Provider)) continue

    const provider = raw.provider as Provider
    const rawCwd = typeof raw.cwd === 'string' ? raw.cwd.trim() : ''
    let cwd = rawCwd || opts.defaultCwd
    if (remapMissing && (!rawCwd || !dirExists(rawCwd))) {
      cwd = opts.defaultCwd
      if (rawCwd && rawCwd !== opts.defaultCwd) remappedCwds++
    }

    const groupId = typeof raw.groupId === 'string' ? (groupMap.get(raw.groupId) ?? null) : null
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 60) : undefined
    const accountId =
      typeof raw.accountId === 'string' && (raw.accountId === 'default' || accountIds.has(raw.accountId))
        ? raw.accountId
        : undefined
    const model =
      typeof raw.model === 'string' && MODEL_NAME_RE.test(raw.model.trim()) ? raw.model.trim() : undefined
    const claudeSessionId =
      provider === 'claude' &&
      typeof raw.claudeSessionId === 'string' &&
      CLAUDE_SESSION_ID_RE.test(raw.claudeSessionId)
        ? raw.claudeSessionId
        : undefined

    if (provider === 'claude' && claudeSessionId && !writtenIds.has(claudeSessionId) && opts.writeTranscript) {
      const entry = (transcripts as Record<string, { content?: unknown }>)[claudeSessionId]
      if (entry && typeof entry.content === 'string') {
        const destDir = await opts.resolveClaudeProjectDir(cwd, accountId)
        if (destDir) {
          const destFile = join(destDir, `${claudeSessionId}.jsonl`)
          if (!fileExists(destFile)) {
            await opts.writeTranscript(destFile, entry.content)
            importedTranscripts++
          }
          writtenIds.add(claudeSessionId)
        }
      }
    }

    importedTabs.push({
      provider,
      cwd,
      groupId,
      ...(name ? { name } : {}),
      ...(accountId ? { accountId } : {}),
      ...(claudeSessionId ? { claudeSessionId } : {}),
      ...(model ? { model } : {})
    })
  }

  let nextTabs: PersistedTab[]
  if (mode === 'replace') {
    nextTabs = importedTabs
  } else {
    const existing = opts.currentSnapshot.tabs ?? []
    const existingClaudeIds = new Set(
      existing.map((t) => t.claudeSessionId).filter((id): id is string => Boolean(id))
    )
    nextTabs = [
      ...existing,
      ...importedTabs.filter((t) => !t.claudeSessionId || !existingClaudeIds.has(t.claudeSessionId))
    ]
  }

  const nextSnapshot: SessionSnapshot = {
    tabs: nextTabs,
    activeIndex:
      mode === 'replace'
        ? 0
        : Math.min(opts.currentSnapshot.activeIndex ?? 0, Math.max(0, nextTabs.length - 1))
  }

  return {
    nextGroups,
    nextSnapshot,
    importedTabs,
    importedGroups,
    importedTranscripts,
    remappedCwds
  }
}
