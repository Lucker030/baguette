import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import type { AppSettings, SessionSnapshot } from '../shared/types'
import { applySessionBundle, buildSessionBundle } from './session-transfer'

function baseSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    defaultCwd: 'D:\\work',
    accounts: [{ id: 'work', label: 'Work', provider: 'claude', configDir: 'C:\\acc\\work' }],
    currentAccountId: null,
    currentAccounts: {},
    groups: [{ id: 'g1', name: 'Main', accountId: 'work' }],
    restoreTabs: true,
    closeToTray: true,
    notifyOnAttention: true,
    agentBridge: true,
    terminalFontSize: 13,
    checkUpdatesOnLaunch: true,
    runtimePrefs: {},
    autoApprove: {},
    lanEnabled: false,
    lanDeviceName: '',
    lanInterface: '',
    linkEnabled: false,
    setupCompleted: true,
    sidebarWidth: 240,
    sidebarCollapsed: false,
    ...overrides
  }
}

describe('session-transfer', () => {
  it('bundles tabs, groups, and Claude transcripts within budget', async () => {
    const sid = '11111111-2222-3333-4444-555555555555'
    const sidBig = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const snapshot: SessionSnapshot = {
      activeIndex: 0,
      tabs: [
        { provider: 'claude', cwd: 'D:\\repo', groupId: 'g1', claudeSessionId: sid, model: 'sonnet' },
        { provider: 'claude', cwd: 'D:\\repo', groupId: 'g1', claudeSessionId: sidBig },
        { provider: 'codex', cwd: 'D:\\repo', groupId: null, name: 'Codex' }
      ]
    }
    const files: Record<string, Buffer> = {
      [join('C:\\proj', `${sid}.jsonl`)]: Buffer.from('{"type":"user"}\n', 'utf8'),
      [join('C:\\proj', `${sidBig}.jsonl`)]: Buffer.alloc(1024, 'x')
    }

    const { bundle, transcriptCount, skippedTranscripts } = await buildSessionBundle({
      snapshot,
      groups: [{ id: 'g1', name: 'Main', accountId: 'work' }],
      sourceHost: 'PC-A',
      resolveClaudeProjectDir: async () => 'C:\\proj',
      readFile: async (p) => {
        if (!files[p]) throw new Error('ENOENT')
        return files[p]
      },
      maxTranscriptBytes: 100,
      now: () => '2026-12-02T00:00:00.000Z'
    })

    expect(transcriptCount).toBe(1)
    expect(skippedTranscripts).toBe(1)
    expect(bundle.tabs).toHaveLength(3)
    expect(bundle.claudeTranscripts[sid].content).toBe('{"type":"user"}\n')
    expect(bundle.claudeTranscripts[sidBig]).toBeUndefined()
  })

  it('merges groups by name, sanitizes unknown accounts, remaps missing cwds, and writes Claude transcripts there', async () => {
    const sid = '11111111-2222-3333-4444-555555555555'
    const written: Record<string, string> = {}

    const res = await applySessionBundle(
      {
        version: 1,
        exportedAt: '2026-12-02T00:00:00.000Z',
        sourceHost: 'PC-A',
        groups: [
          { id: 'old-g1', name: 'Main', accountId: 'missing-acc' },
          { id: 'old-g2', name: 'Side', accountId: 'missing-acc' }
        ],
        tabs: [
          {
            provider: 'claude',
            cwd: 'Z:\\missing\\repo',
            groupId: 'old-g1',
            accountId: 'missing-acc',
            claudeSessionId: sid,
            model: 'sonnet'
          },
          {
            provider: 'antigravity',
            cwd: 'D:\\exists',
            groupId: 'old-g2',
            model: '-bad-flag'
          }
        ],
        claudeTranscripts: {
          [sid]: { content: '{"hello":true}\n' },
          '../escape': { content: 'bad' }
        }
      },
      {
        currentSnapshot: { tabs: [], activeIndex: 0 },
        currentSettings: baseSettings(),
        defaultCwd: 'D:\\default',
        dirExists: (d) => d === 'D:\\exists',
        resolveClaudeProjectDir: async (cwd) => `C:\\claude-proj\\${cwd.replace(/[^A-Za-z0-9]/g, '-')}`,
        fileExists: () => false,
        writeTranscript: async (p, c) => {
          written[p] = c
        }
      }
    )

    expect(res.importedGroups).toBe(1)
    expect(res.nextGroups.map((g) => ({ id: g.id, name: g.name, accountId: g.accountId }))).toEqual([
      { id: 'g1', name: 'Main', accountId: 'work' },
      { id: 'old-g2', name: 'Side', accountId: 'default' }
    ])
    expect(res.remappedCwds).toBe(1)
    expect(res.importedTabs[0]).toEqual({
      provider: 'claude',
      cwd: 'D:\\default',
      groupId: 'g1',
      claudeSessionId: sid,
      model: 'sonnet'
    })
    expect(res.importedTabs[1]).toEqual({
      provider: 'antigravity',
      cwd: 'D:\\exists',
      groupId: 'old-g2'
    })
    expect(res.importedTranscripts).toBe(1)
    expect(written[join('C:\\claude-proj\\D--default', `${sid}.jsonl`)]).toBe('{"hello":true}\n')
  })

  it('never overwrites an existing local transcript file', async () => {
    const sid = '11111111-2222-3333-4444-555555555555'
    let writes = 0
    const res = await applySessionBundle(
      {
        version: 1,
        groups: [],
        tabs: [{ provider: 'claude', cwd: 'D:\\default', groupId: null, claudeSessionId: sid }],
        claudeTranscripts: { [sid]: { content: 'incoming' } }
      },
      {
        currentSnapshot: { tabs: [], activeIndex: 0 },
        currentSettings: baseSettings(),
        defaultCwd: 'D:\\default',
        resolveClaudeProjectDir: async () => 'C:\\proj',
        fileExists: () => true,
        writeTranscript: async () => {
          writes++
        }
      }
    )
    expect(res.importedTranscripts).toBe(0)
    expect(writes).toBe(0)
  })
})
