import { describe, expect, it, vi } from 'vitest'
import type { ProviderMeta } from '../shared/types'
import { getAgyRemoteStatus, parseAgyRemoteStatus, startAgyRemote, stopAgyRemote } from './agy-remote'

const AGY_META: ProviderMeta = {
  id: 'antigravity',
  label: 'Antigravity',
  available: true,
  command: 'C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe',
  windowsCommand: 'C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe',
  runtime: 'windows',
  wslAvailable: false,
  pref: 'auto'
}

describe('parseAgyRemoteStatus', () => {
  it('treats idle Windows output (exit 0, not registered) as not running', () => {
    const out = [
      'Daemon status: not registered',
      'Instance name: not assigned yet; the daemon generates one on its first start.'
    ].join('\n')
    expect(parseAgyRemoteStatus(out, '', 0)).toEqual({ running: false })
  })

  it('extracts running state and instanceName when active', () => {
    const out = ['Daemon status: running', 'Instance name: desk-pc-01'].join('\n')
    expect(parseAgyRemoteStatus(out, '', 0)).toEqual({ running: true, instanceName: 'desk-pc-01' })
  })
})

describe('agy-remote control operations', () => {
  it('rejects invalid instance names', async () => {
    await expect(startAgyRemote({ name: 'bad name!' })).rejects.toThrow(/節點名稱/)
    await expect(startAgyRemote({ name: '-leading-dash' })).rejects.toThrow(/節點名稱/)
  })

  it('auto-enables bridge and MCP when starting and passes argv cleanly', async () => {
    const ensureBridge = vi.fn()
    const ensureMcp = vi.fn(async () => {})
    const execCli = vi
      .fn()
      .mockResolvedValueOnce({ code: 0, stdout: 'Started', stderr: '', timedOut: false })
      .mockResolvedValueOnce({
        code: 0,
        stdout: 'Daemon status: running\nInstance name: main-rig',
        stderr: '',
        timedOut: false
      })

    const status = await startAgyRemote(
      { name: 'main-rig', sessionScoped: true },
      {
        findAgy: async () => AGY_META,
        execCli,
        ensureBridge,
        ensureMcp,
        isMcpRegistered: async () => true,
        isBridgeEnabled: () => true
      }
    )

    expect(ensureBridge).toHaveBeenCalledTimes(1)
    expect(ensureMcp).toHaveBeenCalledTimes(1)
    expect(execCli).toHaveBeenNthCalledWith(
      1,
      AGY_META.windowsCommand,
      ['remote-control', 'start', '--name', 'main-rig', '--session'],
      { timeoutMs: 15_000 }
    )
    expect(status.running).toBe(true)
    expect(status.instanceName).toBe('main-rig')
  })

  it('propagates CLI errors cleanly on start and stop', async () => {
    const execCli = vi.fn().mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: 'Please run agy login first',
      timedOut: false
    })
    await expect(
      startAgyRemote({}, { findAgy: async () => AGY_META, execCli, ensureBridge: () => {}, ensureMcp: async () => {} })
    ).rejects.toThrow(/agy login/)

    await expect(stopAgyRemote({ findAgy: async () => AGY_META, execCli })).rejects.toThrow(/agy login/)
  })

  it('reports agyAvailable=false when CLI is missing', async () => {
    const status = await getAgyRemoteStatus({
      findAgy: async () => undefined,
      isMcpRegistered: async () => false,
      isBridgeEnabled: () => false
    })
    expect(status.agyAvailable).toBe(false)
    expect(status.running).toBe(false)
  })
})
