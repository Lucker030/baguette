import { describe, expect, it } from 'vitest'
import { AGY_AUTO_APPROVE_SETTINGS, autoApproveArgs, modeArgs, readOnlyArgs } from './launch-mode'

describe('autoApproveArgs', () => {
  it("uses accept-edits, --dangerously-skip-permissions, and full-allow settings for agy, and nothing for other CLIs", () => {
    expect(autoApproveArgs('antigravity')).toEqual([
      '--mode',
      'accept-edits',
      '--dangerously-skip-permissions',
      '--settings',
      AGY_AUTO_APPROVE_SETTINGS
    ])
    expect(autoApproveArgs('claude')).toEqual([])
    expect(autoApproveArgs('codex')).toEqual([])
    expect(autoApproveArgs('shell')).toEqual([])
  })

  it('passes the settings as one valid JSON argument', () => {
    expect(JSON.parse(AGY_AUTO_APPROVE_SETTINGS)).toEqual({
      toolPermission: 'always-proceed',
      allowNonWorkspaceAccess: true,
      artifactReviewPolicy: 'always-proceed',
      enableTerminalSandbox: false
    })
  })
})

describe('modeArgs', () => {
  it('adds the switch only when autoApprove is on', () => {
    expect(modeArgs({ provider: 'antigravity', autoApprove: true })).toEqual([
      '--mode',
      'accept-edits',
      '--dangerously-skip-permissions',
      '--settings',
      AGY_AUTO_APPROVE_SETTINGS
    ])
    expect(modeArgs({ provider: 'antigravity' })).toEqual([])
  })

  it('never gives a read-only tab the switch: readOnly wins', () => {
    const args = modeArgs({ provider: 'antigravity', readOnly: true, autoApprove: true })
    expect(args).toEqual(['--mode', 'plan', '--sandbox'])
    expect(args).toEqual(readOnlyArgs('antigravity'))
    expect(args).not.toContain('accept-edits')
    expect(args).not.toContain('--dangerously-skip-permissions')
    expect(args).not.toContain('--settings')
  })
})
