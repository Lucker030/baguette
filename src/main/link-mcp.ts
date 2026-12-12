import { accountKey, mayUse, type CompetitionGuard } from './link-policy'
import { TaskError, type LinkTask, type LinkTaskQueue } from './link-tasks'

// The MCP server baguette-link devices talk to (docs/link-protocol.md §6),
// one JSON-RPC message in, one out. Kept free of HTTP so it can be tested
// with plain objects; link-server.ts does transport and authentication.

export const MCP_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
export const MAX_PROMPT = 20_000

/** A tab as the link layer sees it (from AgentBridge). */
export interface LinkTabInfo {
  id: string
  name: string
  provider: string
  /** undefined = the CLI's default account. */
  accountId?: string
  accountLabel: string
  configDir?: string
  exited: boolean
  /** The CLI is printing right now. */
  active: boolean
}

export interface LinkTabsSource {
  tabs(): LinkTabInfo[]
  tail(id: string, n: number): Promise<string[]>
}

export interface McpContext {
  device: { id: string; name: string; allowed: readonly string[] }
  ip: string
}

export interface McpDeps {
  source: LinkTabsSource
  guard: CompetitionGuard
  queue: LinkTaskQueue
  version: string
  /**
   * Which PC this is. A node is often paired with several baguettes (one MCP
   * server each) and the AI driving it — e.g. from Claude Duet — has to tell
   * them apart.
   */
  hostname?: string
  audit(entry: Record<string, unknown>): void
}

type Json = Record<string, unknown>

interface RpcRequest {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: unknown
}

const TOOLS = [
  {
    name: 'list_tabs',
    description:
      'List the baguette tabs (AI CLI sessions on the baguette PC) this device is allowed to use. Each has a tab id, name, account_alias, kind (claude/codex/copilot/antigravity) and status (idle/busy).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'send',
    description:
      'Send a prompt to a baguette tab. Returns a task_id immediately; the tab works on it in the background. Poll get_result(task_id) until status is done or error (a long answer can take minutes — poll every 10–30 s). One task runs per tab at a time, the rest queue (max 5).',
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: 'string', description: 'Tab id from list_tabs, or its exact name.' },
        prompt: { type: 'string', description: 'The message to send. May not start with ! or /.' }
      },
      required: ['tab', 'prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'get_result',
    description: 'Status and result of a task from send: status is queued, running, done or error; result is the tab\'s answer text.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
      required: ['task_id'],
      additionalProperties: false
    }
  },
  {
    name: 'tail',
    description: 'The last n lines a tab shows (to look at progress or a prompt it is waiting on).',
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: 'string', description: 'Tab id from list_tabs, or its exact name.' },
        n: { type: 'integer', minimum: 1, maximum: 500, default: 50 }
      },
      required: ['tab'],
      additionalProperties: false
    }
  }
]

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString())

export function taskView(t: LinkTask): Json {
  return {
    task_id: t.id,
    tab: t.tab,
    status: t.status,
    result: t.result,
    error: t.error,
    queued_at: iso(t.queuedAt),
    started_at: iso(t.startedAt),
    finished_at: iso(t.finishedAt)
  }
}

class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

export class LinkMcp {
  constructor(private readonly deps: McpDeps) {}

  /** Tabs this device may use right now. */
  visibleTabs(ctx: McpContext): LinkTabInfo[] {
    return this.deps.source
      .tabs()
      .filter((t) => mayUse(this.deps.guard, ctx.device.allowed, { provider: t.provider, accountId: t.accountId, configDir: t.configDir }))
  }

  /** Whether a tab (by id) is still visible to that device — for the task queue's re-check. */
  check(tabId: string, ctx: McpContext): 'ok' | 'not_found' | 'tab_exited' {
    const t = this.visibleTabs(ctx).find((x) => x.id === tabId)
    if (!t) return 'not_found'
    return t.exited ? 'tab_exited' : 'ok'
  }

  /** One JSON-RPC message → the reply, or null for a notification. */
  async handle(msg: unknown, ctx: McpContext): Promise<Json | null> {
    // JSON-RPC batches were dropped from MCP in 2025-06-18, and baguette-link
    // forwards one message per request.
    if (Array.isArray(msg)) return rpcError(null, -32600, 'batches are not supported')
    const req = (msg && typeof msg === 'object' ? msg : {}) as RpcRequest
    const id = req.id
    const isNotification = id === undefined
    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return isNotification ? null : rpcError(id ?? null, -32600, 'invalid request')
    }
    if (isNotification) return null
    try {
      switch (req.method) {
        case 'initialize': {
          const p = (req.params ?? {}) as Json
          const asked = typeof p.protocolVersion === 'string' ? p.protocolVersion : ''
          return rpcResult(id, {
            protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'baguette', version: this.deps.version, ...(this.deps.hostname ? { title: `baguette on ${this.deps.hostname}` } : {}) },
            instructions:
              `Tools to use AI tabs running inside baguette on ${this.deps.hostname ? `the PC "${this.deps.hostname}"` : 'another PC'}. ` +
              'list_tabs → send(tab, prompt) → poll get_result(task_id). Tasks are asynchronous. ' +
              'Other baguette PCs, if paired, are separate MCP servers with their own tabs.'
          })
        }
        case 'ping':
          return rpcResult(id, {})
        case 'tools/list':
          return rpcResult(id, { tools: TOOLS })
        case 'tools/call': {
          const p = (req.params ?? {}) as Json
          const name = typeof p.name === 'string' ? p.name : ''
          const args = (p.arguments && typeof p.arguments === 'object' ? p.arguments : {}) as Json
          return rpcResult(id, await this.callTool(name, args, ctx))
        }
        default:
          return rpcError(id, -32601, `method not found: ${req.method}`)
      }
    } catch (e) {
      return rpcError(id, -32603, (e as Error).message)
    }
  }

  private async callTool(name: string, args: Json, ctx: McpContext): Promise<Json> {
    const audit = (extra: Json): void =>
      this.deps.audit({ event: 'tool', device: { id: ctx.device.id, name: ctx.device.name }, ip: ctx.ip, tool: name, ...extra })
    try {
      switch (name) {
        case 'list_tabs': {
          const tabs = this.visibleTabs(ctx).map((t) => ({
            tab: t.id,
            name: t.name,
            account_alias: t.accountLabel,
            kind: t.provider,
            status: t.active || this.deps.queue.pending(t.id) > 0 ? 'busy' : 'idle'
          }))
          audit({ status: 'ok', count: tabs.length })
          return ok({ host: this.deps.hostname ?? null, tabs })
        }
        case 'send': {
          const tab = this.resolveTab(args.tab, ctx)
          const prompt = typeof args.prompt === 'string' ? args.prompt : ''
          if (!prompt.trim()) throw new ToolError('invalid_argument', 'prompt is required')
          if (prompt.length > MAX_PROMPT) throw new ToolError('invalid_argument', `prompt is longer than ${MAX_PROMPT} characters`)
          if (/^\s*[!/]/.test(prompt)) {
            throw new ToolError('invalid_argument', 'prompts may not start with ! or / (shell escapes and slash commands)')
          }
          if (tab.exited) throw new ToolError('tab_exited', 'the tab has exited')
          const { task, position } = this.deps.queue.submit(ctx.device.id, tab.id, prompt)
          audit({ tab: tab.id, tab_name: tab.name, account: accountKey(tab.provider, tab.accountId), prompt: prompt.slice(0, 200), task_id: task.id, status: task.status })
          return ok({ task_id: task.id, status: task.status, position })
        }
        case 'get_result': {
          const t = this.deps.queue.get(ctx.device.id, args.task_id)
          if (!t) throw new ToolError('not_found', 'no such task (unknown id, another device\'s, or older than 24 h / baguette restarted)')
          return ok(taskView(t))
        }
        case 'tail': {
          const tab = this.resolveTab(args.tab, ctx)
          const n = typeof args.n === 'number' && Number.isFinite(args.n) ? Math.min(500, Math.max(1, Math.floor(args.n))) : 50
          const lines = await this.deps.source.tail(tab.id, n)
          audit({ tab: tab.id, status: 'ok', n })
          return ok({ tab: tab.id, lines })
        }
        default:
          throw new ToolError('invalid_argument', `unknown tool ${name}`)
      }
    } catch (e) {
      const code = e instanceof ToolError || e instanceof TaskError ? e.code : 'internal'
      audit({ tab: typeof args.tab === 'string' ? args.tab.slice(0, 80) : undefined, status: 'error', error: code })
      return fail(code, (e as Error).message)
    }
  }

  /** By id, else by exact (unique) name. Hidden and missing look the same on purpose. */
  private resolveTab(v: unknown, ctx: McpContext): LinkTabInfo {
    const want = typeof v === 'string' ? v.trim() : ''
    if (!want) throw new ToolError('invalid_argument', 'tab is required')
    const tabs = this.visibleTabs(ctx)
    const byId = tabs.find((t) => t.id === want)
    if (byId) return byId
    const byName = tabs.filter((t) => t.name === want)
    if (byName.length === 1) return byName[0]
    if (byName.length > 1) throw new ToolError('invalid_argument', `${byName.length} tabs are named "${want}"; use the tab id`)
    throw new ToolError('not_found', `no tab "${want}" (see list_tabs)`)
  }
}

function ok(obj: Json): Json {
  return { content: [{ type: 'text', text: JSON.stringify(obj) }], structuredContent: obj }
}

function fail(code: string, message: string): Json {
  const obj = { error: { code, message } }
  return { content: [{ type: 'text', text: JSON.stringify(obj) }], structuredContent: obj, isError: true }
}

function rpcResult(id: unknown, result: Json): Json {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id: unknown, code: number, message: string): Json {
  return { jsonrpc: '2.0', id, error: { code, message } }
}
