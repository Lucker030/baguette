import { describe, expect, it } from 'vitest'
import { LinkMcp, type LinkTabInfo, type McpContext } from './link-mcp'
import { CompetitionGuard } from './link-policy'
import { LinkTaskQueue } from './link-tasks'

const TABS: LinkTabInfo[] = [
  { id: 's1', name: 'B 的 Claude', provider: 'claude', accountId: 'personal', accountLabel: 'Personal', exited: false, active: false },
  { id: 's2', name: '科研', provider: 'claude', accountId: 'account', accountLabel: '科研', exited: false, active: false },
  { id: 's3', name: 'codex', provider: 'codex', accountLabel: 'default', exited: false, active: true },
  { id: 's4', name: 'sh', provider: 'shell', accountLabel: 'default', exited: false, active: false }
]

function setup(allowed: string[]) {
  const audits: Record<string, unknown>[] = []
  const queue = new LinkTaskQueue(
    { quietFor: () => Infinity, check: () => 'ok', run: async () => ({ result: 'hi', settled: true }) },
    { sleep: async () => {} }
  )
  const mcp = new LinkMcp({
    source: { tabs: () => TABS, tail: async (_id, n) => Array.from({ length: n }, (_, i) => `line ${i}`) },
    guard: new CompetitionGuard(() => undefined),
    queue,
    version: '9.9.9',
    audit: (e) => audits.push(e)
  })
  const ctx: McpContext = { device: { id: 'dev', name: 'vm', allowed }, ip: '192.168.0.241' }
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ctx)) as {
      result: { structuredContent: Record<string, unknown>; isError?: boolean }
    }
    return r.result
  }
  return { mcp, ctx, call, audits, queue }
}

describe('LinkMcp', () => {
  it('initialize negotiates the protocol version', async () => {
    const { mcp, ctx } = setup([])
    const r = (await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, ctx)) as {
      result: Record<string, unknown>
    }
    expect(r.result.protocolVersion).toBe('2025-03-26')
    const r2 = (await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, ctx)) as {
      result: Record<string, unknown>
    }
    expect(r2.result.protocolVersion).toBe('2025-06-18')
  })

  it('notifications get no reply; unknown methods get -32601; batches are refused', async () => {
    const { mcp, ctx } = setup([])
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx)).toBeNull()
    expect(await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'nope' }, ctx)).toMatchObject({ error: { code: -32601 } })
    expect(await mcp.handle([], ctx)).toMatchObject({ error: { code: -32600 } })
  })

  it('lists the four tools', async () => {
    const { mcp, ctx } = setup([])
    const r = (await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ctx)) as { result: { tools: { name: string }[] } }
    expect(r.result.tools.map((t) => t.name)).toEqual(['list_tabs', 'send', 'get_result', 'tail'])
  })

  it('a new device sees nothing', async () => {
    const { call } = setup([])
    expect((await call('list_tabs')).structuredContent).toEqual({ host: null, tabs: [] })
  })

  it('sees only allowed accounts — never the competition account or shell, even if listed', async () => {
    const { call } = setup(['claude:personal', 'codex:default', 'claude:account', 'shell:default'])
    const tabs = (await call('list_tabs')).structuredContent.tabs as { tab: string; status: string; kind: string; account_alias: string }[]
    expect(tabs.map((t) => t.tab)).toEqual(['s1', 's3'])
    expect(tabs[0]).toEqual({ tab: 's1', name: 'B 的 Claude', account_alias: 'Personal', kind: 'claude', status: 'idle' })
    expect(tabs[1].status).toBe('busy')
  })

  it('send → task id, get_result → done', async () => {
    const { call } = setup(['claude:personal'])
    const sent = (await call('send', { tab: 's1', prompt: 'hello' })).structuredContent
    expect(sent.task_id).toMatch(/[0-9a-f-]{36}/)
    await new Promise((r) => setTimeout(r, 5))
    const res = (await call('get_result', { task_id: sent.task_id })).structuredContent
    expect(res).toMatchObject({ status: 'done', result: 'hi', tab: 's1' })
    expect(typeof res.finished_at).toBe('string')
  })

  it('a tab can be named instead of its id', async () => {
    const { call } = setup(['claude:personal'])
    expect((await call('send', { tab: 'B 的 Claude', prompt: 'hello' })).isError).toBeFalsy()
  })

  it('a hidden tab looks exactly like a missing one', async () => {
    const { call } = setup(['claude:personal'])
    const hidden = await call('send', { tab: 's2', prompt: 'x' })
    const missing = await call('send', { tab: 'zzz', prompt: 'x' })
    expect(hidden.isError).toBe(true)
    expect((hidden.structuredContent.error as { code: string }).code).toBe('not_found')
    expect((missing.structuredContent.error as { code: string }).code).toBe('not_found')
    expect(((await call('tail', { tab: 's2' })).structuredContent.error as { code: string }).code).toBe('not_found')
  })

  it('refuses ! and / prompts, empty and oversized prompts', async () => {
    const { call } = setup(['claude:personal'])
    for (const prompt of ['!rm -rf /', '  /clear', '', 'x'.repeat(20_001)]) {
      const r = await call('send', { tab: 's1', prompt })
      expect((r.structuredContent.error as { code: string }).code).toBe('invalid_argument')
    }
  })

  it('tail clamps n', async () => {
    const { call } = setup(['claude:personal'])
    expect(((await call('tail', { tab: 's1', n: 9999 })).structuredContent.lines as string[]).length).toBe(500)
    expect(((await call('tail', { tab: 's1' })).structuredContent.lines as string[]).length).toBe(50)
  })

  it('audits sends with device, ip and only the first 200 chars of the prompt', async () => {
    const { call, audits } = setup(['claude:personal'])
    await call('send', { tab: 's1', prompt: 'p'.repeat(500) })
    const a = audits.find((x) => x.tool === 'send')!
    expect(a).toMatchObject({ event: 'tool', device: { id: 'dev', name: 'vm' }, ip: '192.168.0.241', tab: 's1' })
    expect((a.prompt as string).length).toBe(200)
  })

  it('another device cannot read a task', async () => {
    const { call, mcp } = setup(['claude:personal'])
    const sent = (await call('send', { tab: 's1', prompt: 'hello' })).structuredContent
    const other: McpContext = { device: { id: 'other', name: 'x', allowed: ['claude:personal'] }, ip: '' }
    const r = (await mcp.handle(
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_result', arguments: { task_id: sent.task_id } } },
      other
    )) as { result: { isError?: boolean } }
    expect(r.result.isError).toBe(true)
  })
})
