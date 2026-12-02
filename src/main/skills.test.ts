import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// skills.ts hand-rolls a small YAML frontmatter parser instead of taking a
// dependency. These tests pin the shapes it actually has to survive in real
// SKILL.md files — notably block scalars, which several bundled skills use.

let home: string
let roots: string[] = []

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  const homedir = (): string => home
  return { ...actual, homedir, default: { ...actual, homedir } }
})

const skillsRoot = (): string => join(home, '.claude', 'skills')
const sharedRoot = (): string => join(home, '.agents', 'skills')

function writeSkill(name: string, skillMd: string | null, root = skillsRoot()): void {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  if (skillMd !== null) writeFileSync(join(dir, 'SKILL.md'), skillMd, 'utf8')
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'lp-skills-'))
  roots.push(root)
  home = join(root, 'home')
  mkdirSync(skillsRoot(), { recursive: true })
  vi.resetModules()
})

afterEach(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
  roots = []
})

describe('listSkills', () => {
  it('reads name and description out of plain frontmatter', async () => {
    writeSkill('my-helper', '---\nname: My Helper\ndescription: Does a thing\n---\n\n# body\n')

    const { listSkills } = await import('./skills')
    const [skill] = listSkills()

    expect(skill.name).toBe('My Helper')
    expect(skill.description).toBe('Does a thing')
    expect(skill.hasSkillMd).toBe(true)
  })

  it('joins a folded block-scalar description into one line', async () => {
    writeSkill(
      'blocky',
      ['---', 'name: Blocky', 'description: >', '  first line', '  second line', '---', ''].join('\n')
    )

    const { listSkills } = await import('./skills')
    expect(listSkills()[0].description).toBe('first line second line')
  })

  it('strips surrounding quotes from a quoted value', async () => {
    writeSkill('quoted', '---\nname: "Quoted Name"\ndescription: \'q desc\'\n---\n')

    const { listSkills } = await import('./skills')
    const [skill] = listSkills()
    expect(skill.name).toBe('Quoted Name')
    expect(skill.description).toBe('q desc')
  })

  it('falls back to the folder name and flags a skill with no SKILL.md', async () => {
    writeSkill('orphan', null)

    const { listSkills } = await import('./skills')
    const [skill] = listSkills()

    expect(skill.name).toBe('orphan')
    expect(skill.hasSkillMd).toBe(false)
    expect(skill.description).toContain('沒有 SKILL.md')
  })

  it('falls back to the folder name when frontmatter is absent or unterminated', async () => {
    writeSkill('no-frontmatter', '# just a heading\n')
    writeSkill('unterminated', '---\nname: Never Closed\n')

    const { listSkills } = await import('./skills')
    const names = listSkills().map((s) => s.name).sort()
    expect(names).toEqual(['no-frontmatter', 'unterminated'])
  })

  it('sorts by display name and ignores loose files in the skills root', async () => {
    writeSkill('b-skill', '---\nname: Zebra\ndescription: z\n---\n')
    writeSkill('a-skill', '---\nname: Alpha\ndescription: a\n---\n')
    writeFileSync(join(skillsRoot(), 'stray.md'), 'not a skill')

    const { listSkills } = await import('./skills')
    expect(listSkills().map((s) => s.name)).toEqual(['Alpha', 'Zebra'])
  })

  it('returns nothing when the skills root does not exist', async () => {
    rmSync(skillsRoot(), { recursive: true, force: true })

    const { listSkills } = await import('./skills')
    expect(listSkills()).toEqual([])
  })
})

describe('listSkills across roots', () => {
  it('lists ~/.agents/skills first and hides its distributed copy in ~/.claude/skills', async () => {
    writeSkill('shared', '---\nname: Shared\ndescription: from agents\n---\n', sharedRoot())
    writeSkill('shared', '---\nname: Shared\ndescription: the copy\n---\n')
    writeSkill('claude-only', '---\nname: Claude Only\ndescription: local\n---\n')
    writeSkill('synced', '---\nname: Synced\n---\n')
    writeSkill('.hidden', '---\nname: Hidden\n---\n', sharedRoot())

    const { listSkills } = await import('./skills')
    const list = listSkills()
    expect(list.map((s) => s.name)).toEqual(['Claude Only', 'Shared'])
    const shared = list.find((s) => s.name === 'Shared')!
    expect(shared.description).toBe('from agents')
    expect(shared.path).toBe(join(sharedRoot(), 'shared'))
    expect(shared.source).toContain('.agents')
  })

  it('adds a project root after the home roots', async () => {
    const project = join(home, 'proj')
    writeSkill('proj-skill', '---\nname: Proj\n---\n', join(project, '.claude', 'skills'))

    const { listSkills } = await import('./skills')
    const [skill] = listSkills(project)
    expect(skill.name).toBe('Proj')
    expect(skill.source).toContain('專案')
  })
})

describe('readSkill / saveSkill / deleteSkill', () => {
  it('reads, saves and deletes a shared skill', async () => {
    writeSkill('demo', '---\nname: Demo\ndescription: d\n---\nbody', sharedRoot())
    const dir = join(sharedRoot(), 'demo')

    const { readSkill, saveSkill, deleteSkill } = await import('./skills')
    const d = readSkill(dir)
    expect(d.content).toContain('body')
    expect(d.editable).toBe(true)
    expect(d.deletable).toBe(true)

    const saved = saveSkill(dir, '---\nname: Demo2\ndescription: new\n---\n')
    expect(saved.name).toBe('Demo2')
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toContain('Demo2')

    deleteSkill(dir)
    expect(existsSync(dir)).toBe(false)
  })

  it('edits a project skill but refuses to delete it', async () => {
    const project = join(home, 'proj')
    writeSkill('p', '---\nname: P\n---\n', join(project, '.claude', 'skills'))
    const dir = join(project, '.claude', 'skills', 'p')

    const { readSkill, deleteSkill } = await import('./skills')
    expect(readSkill(dir, project).deletable).toBe(false)
    expect(() => deleteSkill(dir)).toThrow()
    expect(existsSync(dir)).toBe(true)
  })

  it('rejects paths outside the skill roots, the roots themselves, and traversal', async () => {
    writeSkill('demo', '---\nname: Demo\n---\n', sharedRoot())
    mkdirSync(join(home, 'elsewhere'), { recursive: true })
    writeFileSync(join(home, 'elsewhere', 'SKILL.md'), 'x')

    const { readSkill, saveSkill, deleteSkill } = await import('./skills')
    expect(() => readSkill(join(home, 'elsewhere'))).toThrow()
    expect(() => readSkill(join(sharedRoot(), '..', '..', 'elsewhere'))).toThrow()
    expect(() => saveSkill(join(sharedRoot(), 'demo', '..', '..', 'elsewhere'), 'x')).toThrow()
    expect(() => deleteSkill(sharedRoot())).toThrow()
    expect(() => deleteSkill(join(sharedRoot(), 'demo', 'nested'))).toThrow()
    expect(() => deleteSkill(join(skillsRoot(), 'synced'))).toThrow()
    expect(() => saveSkill(join(sharedRoot(), 'demo'), 'x'.repeat(1024 * 1024 + 1))).toThrow()
    expect(existsSync(join(sharedRoot(), 'demo'))).toBe(true)
    expect(existsSync(sharedRoot())).toBe(true)
  })

  it('refuses a linked skill folder', async () => {
    mkdirSync(join(home, 'target'), { recursive: true })
    writeFileSync(join(home, 'target', 'SKILL.md'), 'x')
    mkdirSync(sharedRoot(), { recursive: true })
    try {
      symlinkSync(join(home, 'target'), join(sharedRoot(), 'linked'), 'junction')
    } catch {
      return // no permission to make links here
    }
    const { readSkill, deleteSkill } = await import('./skills')
    expect(() => readSkill(join(sharedRoot(), 'linked'))).toThrow()
    expect(() => deleteSkill(join(sharedRoot(), 'linked'))).toThrow()
    expect(existsSync(join(home, 'target', 'SKILL.md'))).toBe(true)
  })
})

describe('createSkill', () => {
  it('writes a SKILL.md with frontmatter under a slugified folder', async () => {
    const { createSkill, listSkills } = await import('./skills')
    const created = createSkill('My New Skill', 'when to use it')

    // The shared library, so it syncs and is distributed.
    expect(created.path).toBe(join(sharedRoot(), 'my-new-skill'))
    expect(created.name).toBe('My New Skill')

    // Round-trips: what we wrote is what the scanner reads back.
    const [found] = listSkills()
    expect(found.name).toBe('My New Skill')
    expect(found.description).toBe('when to use it')
  })

  it('never clobbers an existing skill folder', async () => {
    writeSkill('taken', '---\nname: Original\ndescription: keep me\n---\n')

    const { createSkill, listSkills } = await import('./skills')

    const created = createSkill('taken', 'the new one')
    expect(created.path).toBe(join(sharedRoot(), 'taken-2'))
    const descriptions = listSkills().map((s) => s.description).sort()
    expect(descriptions).toEqual(['keep me', 'the new one'])
  })

  it('writes the given content as SKILL.md', async () => {
    const { createSkill } = await import('./skills')
    const created = createSkill('Custom', 'd', '---\nname: Custom\ndescription: own\n---\nhi')
    expect(readFileSync(join(created.path, 'SKILL.md'), 'utf8')).toContain('hi')
    expect(created.description).toBe('own')
  })
})
