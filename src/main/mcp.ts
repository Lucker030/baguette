import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// MCP server for the agent bridge, so any AI CLI (Claude Code, Codex, agy …)
// can open and talk to tabs on this PC or on a paired one, as tools.
//
// It is a separate process that the AI CLI starts over stdio, using
// baguette's own exe as a plain Node runtime:
//
//   ELECTRON_RUN_AS_NODE=1 baguette.exe <…>/app.asar.unpacked/out/main/mcp.js <userData>/agent-bridge.json
//
// (the 內網裝置 screen shows the exact command). It holds no state of its
// own: every tool call becomes one request to the running app's bridge
// (agent-bridge.ts), which relays /v1/devices/<id>/… to the paired PC. The
// bridge file is re-read on every call because the port and token change
// whenever baguette restarts.
//
// Self-contained on purpose — Node builtins only, nothing imported from the
// app — so the build emits it as one standalone file.

type Json = Record<string, unknown>

const bridgeFile = process.argv[2] || join(process.env.APPDATA ?? '', 'baguette', 'agent-bridge.json')

const PROVIDERS = ['claude', 'codex', 'copilot', 'antigravity', 'shell']
const KEYS = ['enter', 'esc', 'tab', 'up', 'down', 'left', 'right', 'ctrl+c', 'ctrl+d', 'y', 'n', '1', '2', '3', '4', '5', '6', '7', '8', '9']

function bridge(method: string, path: string, body?: Json): Promise<Json> {
  let info: { port?: number; token?: string }
  try {
    info = JSON.parse(readFileSync(bridgeFile, 'utf8')) as { port?: number; token?: string }
  } catch {
    return Promise.reject(new Error(`baguette is not running, or its agent bridge is off (設定 → agent bridge). No ${bridgeFile}`))
  }
  const data = body ? Buffer.from(JSON.stringify(body), 'utf8') : undefined
  return new Promise((resolve, reject) => {
    // node:http rather than fetch: a reply can take many minutes, and fetch
    // gives up on headers after five.
    const req = request(
      {
        host: '127.0.0.1',
        port: info.port,
        method,
        path,
        headers: {
          authorization: `Bearer ${info.token}`,
          'content-type': 'application/json',
          ...(data ? { 'content-length': data.length } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          let json: Json = {}
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json
          } catch {
            /* not JSON */
          }
          if ((res.statusCode ?? 500) >= 400) reject(new Error(String(json.error ?? `HTTP ${res.statusCode}`)))
          else resolve(json)
        })
      }
    )
    req.on('error', (e) => reject(new Error(`cannot reach baguette (is it running?): ${e.message}`)))
    req.end(data)
  })
}

/** `/v1` for this PC, `/v1/devices/<id>` for a paired one named by id or name. */
async function base(device: unknown): Promise<string> {
  if (typeof device !== 'string' || !device.trim() || device.trim().toLowerCase() === 'local') return '/v1'
  const want = device.trim().toLowerCase()
  const { devices } = (await bridge('GET', '/v1/devices')) as { devices?: { id: string; name: string; paired: boolean }[] }
  const paired = (devices ?? []).filter((d) => d.paired)
  const hit = paired.find((d) => d.id.toLowerCase() === want) ?? paired.find((d) => d.name.toLowerCase() === want)
  if (!hit) {
    throw new Error(`no paired device "${device}". Paired: ${paired.map((d) => d.name).join(', ') || '(none)'}`)
  }
  return `/v1/devices/${encodeURIComponent(hit.id)}`
}

/**
 * The tab baguette started this process in, from BAGUETTE_SESSION_ID (set on
 * every tab, WSL ones included — see pty-manager.ts). Only meaningful for
 * this PC: the same id on a paired PC is some other tab, or none.
 */
const SELF_TAB = /^[\w-]+$/.test(process.env.BAGUETTE_SESSION_ID ?? '') ? process.env.BAGUETTE_SESSION_ID : undefined

function tabPath(b: string, tab: unknown): string {
  if (typeof tab !== 'string' || !/^[\w-]+$/.test(tab)) throw new Error('tab must be a tab id from baguette_open_tab or baguette_list_tabs')
  return `${b}/tabs/${tab}`
}

/** `tab`, or — on this PC only — the caller's own tab when `tab` is omitted. */
function tabOrSelf(b: string, tab: unknown): string {
  if (tab === undefined || tab === null || tab === '') {
    if (b !== '/v1' || !SELF_TAB) throw new Error('tab is required (your own tab can only be implied on this PC, inside a baguette tab)')
    return tabPath(b, SELF_TAB)
  }
  return tabPath(b, tab)
}

/** `/v1/devices/<id>` for a paired PC; these tools have no meaning on this one. */
async function remoteBase(device: unknown, tool: string): Promise<string> {
  const b = await base(device)
  if (b === '/v1') throw new Error(`device is required: ${tool} works with a paired PC, not this one`)
  return b
}

/** A group in a URL: id or name, percent-encoded. */
function groupPath(b: string, group: unknown): string {
  if (typeof group !== 'string' || !group.trim()) throw new Error('group must be a group id or name (see baguette_list_groups)')
  return `${b}/groups/${encodeURIComponent(group.trim())}`
}

function seconds(v: unknown, dflt: number): number {
  return typeof v === 'number' && v > 0 ? Math.round(v * 1000) : dflt
}

const DEVICE = {
  device: {
    type: 'string',
    description: 'Which PC: the name or id of a paired device (see baguette_devices). Omit for this PC.'
  }
}
const TAB = { tab: { type: 'string', description: 'Tab id, from baguette_open_tab or baguette_list_tabs.' } }
const TAB_OR_SELF = {
  tab: {
    type: 'string',
    description: 'Tab id, from baguette_list_tabs. Omit on this PC to mean your own tab (the one you are running in).'
  }
}
const ACCOUNT_SEL = 'An account id or label (e.g. "科研", "個人帳號"), or "default"; see baguette_list_accounts.'

const TOOLS = [
  {
    name: 'baguette_devices',
    description:
      "List the PCs this baguette is paired with on the LAN and whether each is online. Pass a device's name as `device` to the other tools to act on that PC.",
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'baguette_list_tabs',
    description:
      "List every live tab in baguette on a PC — the user's own and AI-opened ones — with name, provider, status, group, model, account and owner. On this PC the result also says selfTabId: the tab you are running in.",
    inputSchema: { type: 'object', properties: { ...DEVICE } }
  },
  {
    name: 'baguette_open_tab',
    description:
      'Open an AI CLI as a visible tab in baguette (on this PC or a paired one) and wait until it is ready. Returns the tab id. It goes into `group` if given, else the group the user has selected. Tabs are read-only (the agent can answer but not edit files or run commands) unless readOnly is false — a paired PC only allows that if its owner turned it on. provider "shell" opens a plain shell tab and requires readOnly: false.',
    inputSchema: {
      type: 'object',
      properties: {
        ...DEVICE,
        provider: { type: 'string', enum: PROVIDERS, description: 'Which CLI to start.' },
        name: { type: 'string', description: 'Tab name.' },
        cwd: { type: 'string', description: 'Working directory on that PC.' },
        group: { type: 'string', description: 'Sidebar group id or name to put it in.' },
        account: { type: 'string', description: `Account to run it under (claude / codex / copilot). ${ACCOUNT_SEL}` },
        model: { type: 'string', description: 'Model to start with (--model), e.g. opus, sonnet, gpt-5-codex.' },
        readOnly: { type: 'boolean', description: 'Default true. Must be false for provider "shell".' }
      },
      required: ['provider']
    }
  },
  {
    name: 'baguette_send',
    description:
      "Send a message to any tab (pasted, then Enter) and wait for the agent to finish; returns its reply. Messages to a read-only tab may not start with ! or /; writable tabs accept them. On a paired PC, tabs you did not open need that PC's 可寫入. If the reply looks cut off or the agent stopped at a question, use baguette_screen, then baguette_key or baguette_wait.",
    inputSchema: {
      type: 'object',
      properties: {
        ...DEVICE,
        ...TAB,
        text: { type: 'string' },
        timeoutSeconds: { type: 'number', description: 'Give up waiting after this long (default 600).' },
        wait: {
          type: 'boolean',
          description: 'Wait for reply (default true). Pass false to fire async and collect later with baguette_wait_any / baguette_log.'
        }
      },
      required: ['tab', 'text']
    }
  },
  {
    name: 'baguette_key',
    description: 'Press one key in a tab — to answer a prompt such as "1. Yes / 2. No" or a trust dialog. Returns the screen after.',
    inputSchema: {
      type: 'object',
      properties: { ...DEVICE, ...TAB, key: { type: 'string', enum: KEYS } },
      required: ['tab', 'key']
    }
  },
  {
    name: 'baguette_screen',
    description: "Read what any tab's terminal shows right now (the user's own tabs included).",
    inputSchema: {
      type: 'object',
      properties: { ...DEVICE, ...TAB, lines: { type: 'number', description: 'How many lines (default 60).' } },
      required: ['tab']
    }
  },
  {
    name: 'baguette_wait',
    description: 'Wait until any tab stops producing output, then return its screen.',
    inputSchema: {
      type: 'object',
      properties: { ...DEVICE, ...TAB, timeoutSeconds: { type: 'number' } },
      required: ['tab']
    }
  },
  {
    name: 'baguette_close_tab',
    description:
      "Close a tab. On this PC any tab; on a paired PC the ones you opened, or any with that PC's 可寫入.",
    inputSchema: { type: 'object', properties: { ...DEVICE, ...TAB }, required: ['tab'] }
  },
  {
    name: 'baguette_rename_tab',
    description: 'Rename a tab in the sidebar. Omit tab to rename your own.',
    inputSchema: {
      type: 'object',
      properties: { ...DEVICE, ...TAB_OR_SELF, name: { type: 'string', description: 'New name (up to 60 characters).' } },
      required: ['name']
    }
  },
  {
    name: 'baguette_move_tab',
    description: 'Move a tab to another sidebar group. Omit tab to move your own.',
    inputSchema: {
      type: 'object',
      properties: {
        ...DEVICE,
        ...TAB_OR_SELF,
        group: { type: 'string', description: 'Group id or name; "未分組" for no group.' }
      },
      required: ['group']
    }
  },
  {
    name: 'baguette_set_model',
    description:
      "Switch a claude / codex / antigravity tab's model: its CLI restarts with --model and picks its conversation back up. Omit tab for your own (you will be restarted).",
    inputSchema: {
      type: 'object',
      properties: { ...DEVICE, ...TAB_OR_SELF, model: {
          type: 'string',
          description: 'e.g. opus, sonnet, haiku, gpt-5-codex. "" clears the override, back to the CLI\'s default model.'
        }
      },
      required: ['model']
    }
  },
  {
    name: 'baguette_list_accounts',
    description: "List each CLI's accounts (claude / codex / copilot) on a PC and which one new tabs use.",
    inputSchema: {
      type: 'object',
      properties: {
        ...DEVICE,
        checkAuth: {
          type: 'boolean',
          description: 'Default true: include auth health (ok/needsLogin/unknown) for Claude/Codex accounts.'
        }
      }
    }
  },
  {
    name: 'baguette_set_account',
    description:
      "With tab: restart that tab's CLI under another account of the same CLI (a new conversation — the old one belongs to the old account). With provider instead: make it the account new tabs of that CLI use.",
    inputSchema: {
      type: 'object',
      properties: {
        ...DEVICE,
        tab: { type: 'string', description: 'Tab id to switch.' },
        provider: {
          type: 'string',
          enum: ['claude', 'codex', 'copilot', 'antigravity'],
          description: 'Without tab: whose default account to change.'
        },
        account: { type: 'string', description: ACCOUNT_SEL }
      },
      required: ['account']
    }
  },
  {
    name: 'baguette_list_groups',
    description: 'List the sidebar groups on a PC: id, name, bound Claude account and how many tabs are in each.',
    inputSchema: { type: 'object', properties: { ...DEVICE } }
  },
  {
    name: 'baguette_create_group',
    description: 'Create a sidebar group. Claude tabs opened in it run under its account.',
    inputSchema: {
      type: 'object',
      properties: {
        ...DEVICE,
        name: { type: 'string' },
        account: { type: 'string', description: `Claude account the group binds. ${ACCOUNT_SEL}` }
      },
      required: ['name']
    }
  },
  {
    name: 'baguette_rename_group',
    description: 'Rename a sidebar group and/or change the Claude account it binds.',
    inputSchema: {
      type: 'object',
      properties: {
        ...DEVICE,
        group: { type: 'string', description: 'Group id or current name.' },
        name: { type: 'string', description: 'New name.' },
        account: { type: 'string', description: `New Claude account. ${ACCOUNT_SEL}` }
      },
      required: ['group']
    }
  },
  {
    name: 'baguette_delete_group',
    description: 'Delete a sidebar group. Its tabs keep running and move to the first remaining group.',
    inputSchema: {
      type: 'object',
      properties: { ...DEVICE, group: { type: 'string', description: 'Group id or name.' } },
      required: ['group']
    }
  },
  {
    name: 'baguette_shell',
    description:
      'Run a Windows PowerShell 5.1 command directly (no AI tab in between) and return its exit code, stdout and stderr. Omit `device` to run on this PC directly, or pass `device` to run on a paired PC (requires 允許 PowerShell on that PC). Runs non-interactively: never start anything that waits for input.',
    inputSchema: {
      type: 'object',
      properties: {
        ...DEVICE,
        command: { type: 'string', description: 'PowerShell script text; may span lines.' },
        cwd: { type: 'string', description: 'Working directory on that PC.' },
        timeoutSeconds: { type: 'number', description: 'Kill it after this long (default 300, max 3600).' }
      },
      required: ['command']
    }
  },
  {
    name: 'baguette_wait_any',
    description:
      'Wait until the FIRST of several tabs finishes (goes quiet after answering, or exits) and return it with its screen. Use after baguette_send with wait: false to several tabs. A tab that already answered counts at once.',
    inputSchema: {
      type: 'object',
      properties: {
        ...DEVICE,
        tabs: { type: 'array', items: { type: 'string' }, description: '1 to 20 tab ids.' },
        quietMs: { type: 'number', description: 'Silence that counts as finished (default 4000).' },
        timeoutSeconds: { type: 'number', description: 'Give up after this long (default 600).' }
      },
      required: ['tabs']
    }
  },
  {
    name: 'baguette_restart_tab',
    description:
      "Restart a tab's CLI in place, resuming its conversation (e.g. after it hung or a login). Omit tab for your own (you will be restarted).",
    inputSchema: { type: 'object', properties: { ...DEVICE, ...TAB_OR_SELF } }
  },
  {
    name: 'baguette_log',
    description:
      "Read a tab's output as plain text, incrementally. By default from where the last message was sent to it; pass since = the previous call's nextOffset to read only what is new. truncated means older text was dropped.",
    inputSchema: {
      type: 'object',
      properties: {
        ...DEVICE,
        ...TAB,
        since: { type: 'number', description: 'Offset to read from (nextOffset of the previous call).' },
        maxChars: { type: 'number', description: 'At most this many characters (default 20000, max 100000).' }
      },
      required: ['tab']
    }
  },
  {
    name: 'baguette_set_readonly',
    description:
      "Turn a tab's read-only mode on or off: its CLI restarts with or without the read-only flags and resumes its conversation. Turning it off needs write permission on that PC. Not for shell tabs.",
    inputSchema: {
      type: 'object',
      properties: { ...DEVICE, ...TAB, readOnly: { type: 'boolean' } },
      required: ['tab', 'readOnly']
    }
  },
  {
    name: 'baguette_push_file',
    description:
      'Copy a file from this PC to a paired PC (up to 16 MB). Needs 允許 PowerShell on that PC for this one. Overwrites remotePath.',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'The name or id of a paired device (see baguette_devices).' },
        localPath: { type: 'string', description: 'File on this PC.' },
        remotePath: { type: 'string', description: 'Absolute destination path on that PC; folders are created.' }
      },
      required: ['device', 'localPath', 'remotePath']
    }
  },
  {
    name: 'baguette_pull_file',
    description:
      'Copy a file from a paired PC to this PC (up to 16 MB). Needs 允許 PowerShell on that PC for this one. Overwrites localPath.',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'The name or id of a paired device (see baguette_devices).' },
        remotePath: { type: 'string', description: 'Absolute path of the file on that PC.' },
        localPath: { type: 'string', description: 'Destination on this PC; folders are created.' }
      },
      required: ['device', 'remotePath', 'localPath']
    }
  },
  {
    name: 'baguette_sync_skills',
    description:
      'Sync the Skills library (~/.agents/skills) with a paired PC now, like pressing 開始同步. Both PCs must have ticked Skills for each other.',
    inputSchema: {
      type: 'object',
      properties: { device: { type: 'string', description: 'The name or id of a paired device (see baguette_devices).' } },
      required: ['device']
    }
  },
  {
    name: 'baguette_list_schedules',
    description: 'List all scheduled AI jobs on this PC or a paired PC, including nextRunAt and lastStatus.',
    inputSchema: { type: 'object', properties: { ...DEVICE } }
  },
  {
    name: 'baguette_create_schedule',
    description:
      'Create a scheduled AI job (once / interval / daily / cron). When due, baguette opens a visible tab (or reuses targetTabId) and sends the prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        ...DEVICE,
        name: { type: 'string', description: 'Job name.' },
        kind: { type: 'string', enum: ['once', 'interval', 'daily', 'cron'], description: 'Schedule kind.' },
        runAt: { type: 'string', description: 'ISO timestamp (for kind="once").' },
        delayMinutes: { type: 'number', description: 'Minutes from now (alternative to runAt for kind="once").' },
        everyMinutes: { type: 'number', description: 'Interval in minutes 1..10080 (for kind="interval").' },
        dailyTime: { type: 'string', description: 'Local 24h time HH:MM (for kind="daily").' },
        cronExpr: { type: 'string', description: '5-field cron expression: min hour dom month dow (for kind="cron").' },
        provider: { type: 'string', enum: PROVIDERS, description: 'CLI to run.' },
        prompt: { type: 'string', description: 'Prompt or command to send when triggered.' },
        cwd: { type: 'string', description: 'Working directory.' },
        groupId: { type: 'string', description: 'Sidebar group id.' },
        accountId: { type: 'string', description: 'Account id.' },
        model: { type: 'string', description: 'Optional model override.' },
        readOnly: { type: 'boolean', description: 'Default true for AI CLIs, false for shell.' },
        targetTabId: { type: 'string', description: 'Optional existing tab id to reuse if still running.' },
        enabled: { type: 'boolean', description: 'Default true.' }
      },
      required: ['name', 'kind', 'provider', 'prompt']
    }
  },
  {
    name: 'baguette_delete_schedule',
    description: 'Delete a scheduled AI job by id.',
    inputSchema: {
      type: 'object',
      properties: { ...DEVICE, id: { type: 'string', description: 'Schedule id.' } },
      required: ['id']
    }
  },
  {
    name: 'baguette_toggle_schedule',
    description: 'Enable or disable a scheduled AI job.',
    inputSchema: {
      type: 'object',
      properties: {
        ...DEVICE,
        id: { type: 'string', description: 'Schedule id.' },
        enabled: { type: 'boolean' }
      },
      required: ['id', 'enabled']
    }
  },
  {
    name: 'baguette_run_schedule',
    description: 'Trigger a scheduled AI job immediately.',
    inputSchema: {
      type: 'object',
      properties: { ...DEVICE, id: { type: 'string', description: 'Schedule id.' } },
      required: ['id']
    }
  }
]

// MCP tool annotations. Clients use them to decide what needs the user's
// approval: Codex refuses an unannotated tool outright when its approval
// policy is "never" (seen 2026-10-25), so the tools that only read say so.
// The others act (open a tab, type, close or rename one, manage groups and
// accounts), though never on files directly. baguette_shell is the
// exception: it can do anything on that PC, so it is marked destructive —
// as are the file tools, which overwrite a file wherever they are pointed.
const READ_ONLY = new Set([
  'baguette_devices',
  'baguette_list_tabs',
  'baguette_screen',
  'baguette_wait',
  'baguette_wait_any',
  'baguette_log',
  'baguette_list_groups',
  'baguette_list_accounts',
  'baguette_list_schedules'
])
const DESTRUCTIVE = new Set(['baguette_shell', 'baguette_push_file', 'baguette_pull_file'])
for (const t of TOOLS as (typeof TOOLS[number] & { annotations?: Json })[]) {
  t.annotations = READ_ONLY.has(t.name)
    ? { readOnlyHint: true, openWorldHint: false }
    : { readOnlyHint: false, destructiveHint: DESTRUCTIVE.has(t.name), idempotentHint: false, openWorldHint: false }
}

async function callTool(name: string, a: Json): Promise<string> {
  switch (name) {
    case 'baguette_devices': {
      const { devices } = (await bridge('GET', '/v1/devices')) as { devices?: Json[] }
      const paired = (devices ?? []).filter((d) => d.paired)
      if (!paired.length) return 'No paired devices. Pair one in baguette → 內網裝置.'
      return paired.map((d) => `${d.name}  (${d.online ? 'online' : 'offline'}${d.address ? `, ${d.address}` : ''}, id ${d.id})`).join('\n')
    }
    case 'baguette_list_tabs': {
      const b = await base(a.device)
      const r = await bridge('GET', `${b}/tabs`)
      return JSON.stringify(b === '/v1' && SELF_TAB ? { selfTabId: SELF_TAB, ...r } : r, null, 2)
    }
    case 'baguette_open_tab': {
      const r = await bridge('POST', `${await base(a.device)}/tabs`, {
        provider: a.provider,
        name: a.name,
        cwd: a.cwd,
        group: a.group,
        account: a.account,
        model: a.model,
        readOnly: a.readOnly !== false
      })
      return JSON.stringify(r, null, 2)
    }
    case 'baguette_rename_tab': {
      const r = await bridge('POST', `${tabOrSelf(await base(a.device), a.tab)}/rename`, { name: a.name })
      return JSON.stringify(r, null, 2)
    }
    case 'baguette_move_tab': {
      const r = await bridge('POST', `${tabOrSelf(await base(a.device), a.tab)}/move`, { group: a.group })
      return JSON.stringify(r, null, 2)
    }
    case 'baguette_set_model': {
      const r = await bridge('POST', `${tabOrSelf(await base(a.device), a.tab)}/model`, { model: a.model })
      return JSON.stringify(r, null, 2)
    }
    case 'baguette_list_accounts': {
      const q = a.checkAuth !== false ? '?checkAuth=1' : ''
      return JSON.stringify(await bridge('GET', `${await base(a.device)}/accounts${q}`), null, 2)
    }
    case 'baguette_set_account': {
      const b = await base(a.device)
      if (typeof a.tab === 'string' && a.tab) {
        return JSON.stringify(await bridge('POST', `${tabPath(b, a.tab)}/account`, { account: a.account }), null, 2)
      }
      if (typeof a.provider === 'string' && a.provider) {
        return JSON.stringify(await bridge('POST', `${b}/accounts/current`, { provider: a.provider, account: a.account }), null, 2)
      }
      throw new Error('give tab (switch that tab) or provider (change the default for new tabs)')
    }
    case 'baguette_list_groups':
      return JSON.stringify(await bridge('GET', `${await base(a.device)}/groups`), null, 2)
    case 'baguette_create_group': {
      const r = await bridge('POST', `${await base(a.device)}/groups`, { name: a.name, account: a.account })
      return JSON.stringify(r, null, 2)
    }
    case 'baguette_rename_group': {
      const r = await bridge('POST', `${groupPath(await base(a.device), a.group)}/rename`, { name: a.name, account: a.account })
      return JSON.stringify(r, null, 2)
    }
    case 'baguette_delete_group':
      return JSON.stringify(await bridge('DELETE', groupPath(await base(a.device), a.group)), null, 2)
    case 'baguette_send': {
      const r = await bridge('POST', `${tabPath(await base(a.device), a.tab)}/input`, {
        text: a.text,
        timeoutMs: seconds(a.timeoutSeconds, 600_000),
        ...(a.wait === false ? { wait: false } : {})
      })
      if (r.sent === true && r.reply === undefined) return JSON.stringify({ sent: true, tab: a.tab, sinceOffset: r.sinceOffset })
      const head = r.settled === false ? '[still working — check again with baguette_wait]\n' : ''
      return head + String(r.reply ?? '')
    }
    case 'baguette_key': {
      const r = await bridge('POST', `${tabPath(await base(a.device), a.tab)}/input`, { key: a.key })
      return String(r.screen ?? '')
    }
    case 'baguette_screen': {
      const lines = typeof a.lines === 'number' ? Math.round(a.lines) : 60
      const r = await bridge('GET', `${tabPath(await base(a.device), a.tab)}/screen?lines=${lines}`)
      return String(r.screen ?? '')
    }
    case 'baguette_wait': {
      const r = await bridge('POST', `${tabPath(await base(a.device), a.tab)}/wait`, { timeoutMs: seconds(a.timeoutSeconds, 600_000) })
      return (r.settled === false ? '[still working]\n' : '') + String(r.screen ?? '')
    }
    case 'baguette_close_tab':
      await bridge('DELETE', tabPath(await base(a.device), a.tab))
      return 'closed'
    case 'baguette_wait_any': {
      const r = await bridge('POST', `${await base(a.device)}/tabs/wait-any`, {
        tabs: a.tabs,
        ...(typeof a.quietMs === 'number' ? { quietMs: a.quietMs } : {}),
        timeoutMs: seconds(a.timeoutSeconds, 600_000)
      })
      return JSON.stringify(r, null, 2)
    }
    case 'baguette_restart_tab':
      return JSON.stringify(await bridge('POST', `${tabOrSelf(await base(a.device), a.tab)}/restart`, {}), null, 2)
    case 'baguette_log': {
      const q = new URLSearchParams()
      if (typeof a.since === 'number') q.set('since', String(Math.max(0, Math.floor(a.since))))
      if (typeof a.maxChars === 'number') q.set('maxChars', String(Math.round(a.maxChars)))
      const qs = q.toString()
      const r = await bridge('GET', `${tabPath(await base(a.device), a.tab)}/log${qs ? `?${qs}` : ''}`)
      const { text, ...meta } = r
      const head = `[offsets ${String(r.actualSince)}–${String(r.nextOffset)} of ${String(r.latestOffset)}${r.truncated ? ', older text dropped' : ''}${r.hasMore ? ', more: call again with since=' + String(r.nextOffset) : ''}]`
      return `${head}\n${String(text ?? '')}\n${JSON.stringify({ id: meta.id, status: meta.status, nextOffset: meta.nextOffset })}`
    }
    case 'baguette_set_readonly': {
      if (typeof a.readOnly !== 'boolean') throw new Error('readOnly must be true or false')
      const r = await bridge('POST', `${tabPath(await base(a.device), a.tab)}/readonly`, { readOnly: a.readOnly })
      return JSON.stringify(r, null, 2)
    }
    case 'baguette_push_file': {
      const b = await remoteBase(a.device, 'baguette_push_file')
      return JSON.stringify(await bridge('POST', `${b}/files/push`, { localPath: a.localPath, remotePath: a.remotePath }), null, 2)
    }
    case 'baguette_pull_file': {
      const b = await remoteBase(a.device, 'baguette_pull_file')
      return JSON.stringify(await bridge('POST', `${b}/files/pull`, { remotePath: a.remotePath, localPath: a.localPath }), null, 2)
    }
    case 'baguette_sync_skills': {
      const b = await remoteBase(a.device, 'baguette_sync_skills')
      return JSON.stringify(await bridge('POST', `${b}/sync/skills`, {}), null, 2)
    }
    case 'baguette_shell': {
      const b = await base(a.device)
      const r = await bridge('POST', `${b}/shell`, { command: a.command, cwd: a.cwd, timeoutMs: seconds(a.timeoutSeconds, 300_000) })
      const head = `exit ${String(r.exitCode)}${r.timedOut ? ' (timed out, killed)' : ''}${r.truncated ? ' (output truncated)' : ''} · ${String(r.durationMs)}ms`
      const parts = [head]
      if (r.stdout) parts.push(String(r.stdout).trimEnd())
      if (r.stderr) parts.push(`[stderr]\n${String(r.stderr).trimEnd()}`)
      return parts.join('\n')
    }
    case 'baguette_list_schedules':
      return JSON.stringify(await bridge('GET', `${await base(a.device)}/schedules`), null, 2)
    case 'baguette_create_schedule': {
      const { device: _d, ...rest } = a
      void _d
      return JSON.stringify(await bridge('POST', `${await base(a.device)}/schedules`, rest), null, 2)
    }
    case 'baguette_delete_schedule': {
      if (typeof a.id !== 'string' || !/^[\w-]+$/.test(a.id)) throw new Error('id must be a schedule id')
      return JSON.stringify(await bridge('DELETE', `${await base(a.device)}/schedules/${a.id}`), null, 2)
    }
    case 'baguette_toggle_schedule': {
      if (typeof a.id !== 'string' || !/^[\w-]+$/.test(a.id)) throw new Error('id must be a schedule id')
      if (typeof a.enabled !== 'boolean') throw new Error('enabled must be true or false')
      return JSON.stringify(await bridge('POST', `${await base(a.device)}/schedules/${a.id}/toggle`, { enabled: a.enabled }), null, 2)
    }
    case 'baguette_run_schedule': {
      if (typeof a.id !== 'string' || !/^[\w-]+$/.test(a.id)) throw new Error('id must be a schedule id')
      return JSON.stringify(await bridge('POST', `${await base(a.device)}/schedules/${a.id}/run`, {}), null, 2)
    }
  }
  throw new Error(`unknown tool ${name}`)
}

// ---- JSON-RPC over stdio (one message per line) ----

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

function reply(msg: Json): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
}

async function handle(msg: Json): Promise<void> {
  const { id, method } = msg
  const params = (msg.params ?? {}) as Json
  const isRequest = id !== undefined && id !== null
  try {
    switch (method) {
      case 'initialize': {
        const asked = String(params.protocolVersion ?? '')
        return reply({
          id,
          result: {
            protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'baguette', version: '1' },
            instructions:
              'Drive AI CLI tabs in baguette on this PC or on paired LAN PCs: baguette_devices → baguette_open_tab → baguette_send. Every live tab is listed (baguette_list_tabs) and can be read, renamed, moved between groups, switched to another model or account; groups are managed with baguette_*_group. Omitting tab means your own tab on this PC. baguette_shell runs PowerShell on a paired PC directly, and baguette_push_file / baguette_pull_file copy files to and from it, if that PC allowed it. To run several tabs at once: baguette_send with wait: false to each, then baguette_wait_any; read output incrementally with baguette_log.'
          }
        })
      }
      case 'ping':
        return reply({ id, result: {} })
      case 'tools/list':
        return reply({ id, result: { tools: TOOLS } })
      case 'tools/call': {
        const name = String(params.name ?? '')
        const args = (params.arguments ?? {}) as Json
        try {
          const text = await callTool(name, args)
          return reply({ id, result: { content: [{ type: 'text', text }] } })
        } catch (e) {
          // A failed tool is a result the model reads, not a protocol error.
          return reply({ id, result: { content: [{ type: 'text', text: (e as Error).message }], isError: true } })
        }
      }
      default:
        if (isRequest) reply({ id, error: { code: -32601, message: `method not found: ${String(method)}` } })
    }
  } catch (e) {
    if (isRequest) reply({ id, error: { code: -32603, message: (e as Error).message } })
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  let msg: Json
  try {
    msg = JSON.parse(line) as Json
  } catch {
    return reply({ id: null, error: { code: -32700, message: 'parse error' } })
  }
  void handle(msg)
})
