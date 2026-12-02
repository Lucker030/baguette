import { readdirSync, readFileSync, existsSync, statSync, lstatSync, mkdirSync, rmSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import os from 'node:os'
import type { SkillDetail, SkillInfo } from '../shared/types'
import { writeFileAtomic } from './atomic-write'
import { safeSegment } from './lan-sync-adapters'

export interface Root {
  root: string
  source: string
}

export const SHARED_SKILLS_SOURCE = '共用庫 (~/.agents/skills)'
export const USER_SKILLS_SOURCE = '本機 (~/.claude)'
export const PROJECT_SKILLS_SOURCE = '專案 (.claude)'

/** Largest SKILL.md the editor reads or writes. */
export const MAX_SKILL_MD_BYTES = 1024 * 1024

/** ~/.agents/skills: the user's own skill library, what LAN sync and distribution work from. */
export function sharedSkillsRoot(homeDir = os.homedir()): string {
  return join(homeDir, '.agents', 'skills')
}

/**
 * Directories that may contain skills, each a folder with a SKILL.md, in
 * priority order.
 *
 * ~/.agents/skills comes first: it is the library LAN sync works on and the
 * source distributeSkills copies into every AI's folder, so ~/.claude/skills
 * mostly holds generated copies of it. Listing only ~/.claude/skills (as
 * before) showed the UI a different set than the one that syncs.
 *
 * The project root is the user's default working directory, not
 * `process.cwd()`: for the installed app cwd is wherever the shortcut launched
 * it from (typically the install dir), so a project-scoped `.claude/skills`
 * could never have been found there.
 */
function skillRoots(projectRoot?: string, homeDir = os.homedir()): Root[] {
  const roots: Root[] = [
    { root: sharedSkillsRoot(homeDir), source: SHARED_SKILLS_SOURCE },
    { root: join(homeDir, '.claude', 'skills'), source: USER_SKILLS_SOURCE }
  ]
  if (projectRoot) {
    const projectSkills = join(projectRoot, '.claude', 'skills')
    if (!roots.some((r) => samePath(r.root, projectSkills))) roots.push({ root: projectSkills, source: PROJECT_SKILLS_SOURCE })
  }
  return roots
}

/** The roots a skill may be deleted from: never a project's own folder. */
function deletableRoots(homeDir: string): Root[] {
  return skillRoots(undefined, homeDir)
}

function samePath(a: string, b: string): boolean {
  const ra = resolve(a)
  const rb = resolve(b)
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

/** Folder names compare case-insensitively where the file system does. */
function nameKey(entry: string): string {
  return process.platform === 'win32' ? entry.toLowerCase() : entry
}

/** A folder name that can be a skill: the same rule sync uses, minus its own folders. */
function skillFolderOk(name: string): boolean {
  return safeSegment(name) && !name.startsWith('.') && name !== 'synced'
}

function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * Resolve a skill path that came from the renderer to `<root>/<folder>` of one
 * of `roots`, or throw. The path is untrusted: it must be a direct child of a
 * root (not the root itself, nothing deeper, no `..`), the folder must be a
 * plain name, and neither the folder nor its SKILL.md may be a link — a link
 * would let an edit or a delete reach outside the skill libraries.
 */
export function resolveSafeSkillPath(skillPath: string, roots: Root[]): { dir: string; root: Root; folder: string } {
  if (typeof skillPath !== 'string' || !skillPath || skillPath.length > 4096 || skillPath.includes('\0')) {
    throw new Error('不合法的 skill 路徑')
  }
  const dir = resolve(skillPath)
  for (const root of roots) {
    const rel = relative(resolve(root.root), dir)
    if (!rel || isAbsolute(rel) || rel.includes(sep) || rel.includes('/')) continue
    if (!skillFolderOk(rel)) throw new Error(`不允許的 skill 資料夾：${rel}`)
    if (isSymlink(dir)) throw new Error('skill 資料夾是連結，不能編輯')
    if (isSymlink(join(dir, 'SKILL.md'))) throw new Error('SKILL.md 是連結，不能編輯')
    return { dir, root, folder: rel }
  }
  throw new Error('這個路徑不在 skill 庫裡')
}

/** Extract `name` and `description` from a SKILL.md YAML frontmatter block. */
function parseFrontmatter(md: string): { name?: string; description?: string } {
  if (!md.startsWith('---')) return {}
  const end = md.indexOf('\n---', 3)
  if (end === -1) return {}
  const block = md.slice(3, end)
  const lines = block.split(/\r?\n/)
  const out: { name?: string; description?: string } = {}
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const m = /^(name|description):\s*(.*)$/.exec(line)
    if (!m) continue
    const key = m[1] as 'name' | 'description'
    let value = m[2].trim()
    // Handle folded/literal block scalars (`>` or `|`): gather indented lines.
    if (value === '>' || value === '|' || value === '') {
      const gathered: string[] = value && value !== '>' && value !== '|' ? [value] : []
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\s+\S/.test(lines[j])) gathered.push(lines[j].trim())
        else break
      }
      value = gathered.join(' ').trim()
    }
    value = value.replace(/^["']|["']$/g, '')
    out[key] = value
  }
  return out
}

function skillInfo(dir: string, entry: string, source: string, md: string | null): SkillInfo {
  const meta = md !== null ? parseFrontmatter(md) : {}
  return {
    id: `${source}:${entry}`,
    name: meta.name || entry,
    description: meta.description || (md !== null ? '' : '（此資料夾沒有 SKILL.md）'),
    path: dir,
    source,
    hasSkillMd: md !== null
  }
}

/**
 * Scan all known roots and return the discovered skills. A folder name seen
 * in an earlier root hides the same name in later ones, so a copy
 * distributeSkills put in ~/.claude/skills does not show up a second time
 * beside its source in ~/.agents/skills.
 */
export function listSkills(projectRoot?: string, homeDir = os.homedir()): SkillInfo[] {
  const results: SkillInfo[] = []
  const seen = new Set<string>()

  for (const { root, source } of skillRoots(projectRoot, homeDir)) {
    if (!existsSync(root)) continue
    let entries: string[]
    try {
      entries = readdirSync(root)
    } catch {
      continue
    }
    for (const entry of entries) {
      // `synced` is Claude Code's own copy of claude.ai skills; dot folders
      // are sync/distribution work dirs.
      if (entry.startsWith('.') || entry === 'synced') continue
      const dir = join(root, entry)
      let isDir: boolean
      try {
        isDir = statSync(dir).isDirectory()
      } catch {
        continue
      }
      if (!isDir) continue
      if (seen.has(nameKey(entry))) continue
      seen.add(nameKey(entry))

      const skillMd = join(dir, 'SKILL.md')
      let md: string | null = null
      if (existsSync(skillMd)) {
        try {
          md = readFileSync(skillMd, 'utf8')
        } catch {
          md = '' /* unreadable — fall back to folder name */
        }
      }
      results.push(skillInfo(dir, entry, source, md))
    }
  }

  results.sort((a, b) => a.name.localeCompare(b.name))
  return results
}

/** Turn a display name into a safe skill folder name. */
function skillSlug(name: string): string {
  const base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return base.slice(0, 80).replace(/-+$/, '') || 'skill'
}

function checkContent(content: unknown): string {
  if (typeof content !== 'string') throw new Error('SKILL.md 內容必須是文字')
  if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_MD_BYTES) throw new Error('SKILL.md 超過 1MB')
  return content
}

/**
 * Create a new skill under ~/.agents/skills/<slug>/SKILL.md — the shared
 * library, so it syncs over the LAN and is distributed to every AI. Throws
 * nothing on a name clash: it picks the next free `<slug>-N`, checked against
 * ~/.claude/skills too so distribution never lands on a folder the user made
 * there by hand.
 */
export function createSkill(name: string, description: string, content?: string, homeDir = os.homedir()): SkillInfo {
  const root = sharedSkillsRoot(homeDir)
  const userRoot = join(homeDir, '.claude', 'skills')
  const cleanName = String(name ?? '').trim()
  const cleanDesc = String(description ?? '').trim().replace(/\r?\n/g, ' ')
  const slug = skillSlug(cleanName)
  if (!skillFolderOk(slug)) throw new Error(`不允許的 skill 名稱：${slug}`)
  const taken = (folder: string): boolean => existsSync(join(root, folder)) || existsSync(join(userRoot, folder))
  let folder = slug
  // Avoid clobbering an existing skill folder.
  let suffix = 2
  while (taken(folder)) folder = `${slug}-${suffix++}`
  const dir = join(root, folder)
  mkdirSync(dir, { recursive: true })

  const shownName = cleanName || slug
  const md =
    content !== undefined
      ? checkContent(content)
      : `---\nname: ${shownName}\ndescription: ${cleanDesc}\n---\n\n# ${shownName}\n\n${cleanDesc}\n`
  writeFileAtomic(join(dir, 'SKILL.md'), md)

  return skillInfo(dir, folder, SHARED_SKILLS_SOURCE, md)
}

/** One skill with its SKILL.md text, for the editor. */
export function readSkill(skillPath: string, projectRoot?: string, homeDir = os.homedir()): SkillDetail {
  const { dir, root, folder } = resolveSafeSkillPath(skillPath, skillRoots(projectRoot, homeDir))
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error('找不到這個 skill')
  const skillMd = join(dir, 'SKILL.md')
  let md: string | null = null
  if (existsSync(skillMd)) {
    if (statSync(skillMd).size > MAX_SKILL_MD_BYTES) throw new Error('SKILL.md 超過 1MB')
    md = readFileSync(skillMd, 'utf8')
  }
  const deletable = deletableRoots(homeDir).some((r) => samePath(r.root, root.root))
  return { ...skillInfo(dir, folder, root.source, md), content: md ?? '', editable: true, deletable }
}

/** Overwrite a skill's SKILL.md (atomically) and return it re-read. */
export function saveSkill(skillPath: string, content: string, projectRoot?: string, homeDir = os.homedir()): SkillDetail {
  const text = checkContent(content)
  const { dir } = resolveSafeSkillPath(skillPath, skillRoots(projectRoot, homeDir))
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error('找不到這個 skill')
  writeFileAtomic(join(dir, 'SKILL.md'), text)
  return readSkill(dir, projectRoot, homeDir)
}

/**
 * Delete a skill folder from ~/.agents/skills or ~/.claude/skills. A
 * project's `.claude/skills` belongs to that repo and is never deleted from
 * here.
 */
export function deleteSkill(skillPath: string, homeDir = os.homedir()): void {
  const { dir } = resolveSafeSkillPath(skillPath, deletableRoots(homeDir))
  if (!existsSync(dir)) return
  if (!lstatSync(dir).isDirectory()) throw new Error('這不是 skill 資料夾')
  rmSync(dir, { recursive: true, force: true })
}

/** Whether a skill lives in the shared library (so a change needs distributing). */
export function isSharedSkill(skillPath: string, homeDir = os.homedir()): boolean {
  const rel = relative(resolve(sharedSkillsRoot(homeDir)), resolve(skillPath))
  return !!rel && !isAbsolute(rel) && !rel.startsWith('..')
}
