import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve as resolvePath } from 'node:path'
import type { AccountProvider, Provider, ScheduledJob, SessionGroup, SessionInfo } from '../shared/types'
import { MODEL_NAME_RE, PROVIDERS, isAccountProvider } from '../shared/types'
import { writeFileAtomic } from './atomic-write'
import { describeError, log } from './log'
import { MAX_LAN_FILE_BYTES } from './lan'
import { MAX_COMMAND, SHELL_TIMEOUT_DEFAULT_MS, SHELL_TIMEOUT_MAX_MS, type ShellRequest, type ShellResult } from './remote-shell'

// The agent bridge lets an AI running in one tab (or anywhere else on this
// machine) open another CLI as a real, visible tab, type into it, and read
// what it answers — so the user can sit and watch two agents talk instead of
// the conversation happening in a background process they never see.
//
// Shape: a tiny HTTP server on 127.0.0.1 with a random port and a bearer
// token, both written to `agent-bridge.json` in userData for callers to read.
// Callers in WSL reach it through Windows' own curl.exe, because a WSL2 VM's
// localhost is not the host's.
//
// What a caller may touch (the user asked for AIs to manage every tab, not
// only the ones they opened):
// - every live tab is visible, the user's own included, and readable by
//   this PC and by any paired PC;
// - this PC (LOCAL_CALLER: an AI in one of its tabs, or the MCP server) may
//   also type into, rename, move, re-model, re-account and close any tab,
//   and manage groups and the current accounts;
// - a paired PC may do those only with this PC's allowWrite for it — except
//   type into / rename / close the tabs it opened itself, as before;
// - tabs an AI opens still start read-only by default (see readOnlyArgs in
//   launch-mode.ts), and those never take a `!` / `/` line. A shell tab can
//   only be opened writable (readOnly: false), so only by a caller allowed to.
//
// The same calls arrive from paired PCs over the LAN (lan.ts) as exec() with
// a Caller naming that device. The HTTP server also relays
// /v1/devices/<id>/... to a paired PC, so a local AI (or the MCP server,
// mcp.ts) reaches every PC through one port.

/** The slice of PtyManager the bridge needs, structural so tests can fake it. */
export interface BridgePty {
  on(event: 'output', listener: (p: { id: string; data: string }) => void): unknown
  on(event: 'resize', listener: (p: { id: string; cols: number; rows: number }) => void): unknown
  on(event: 'exit', listener: (p: { id: string; code: number }) => void): unknown
  write(id: string, data: string): void
  list(): SessionInfo[]
  backlogOf(id: string): string
  sizeOf(id: string): { cols: number; rows: number } | undefined
}

export interface OpenTabRequest {
  provider: Provider
  name?: string
  cwd?: string
  accountId?: string
  /** Group to file it under (null = 未分組); absent = the user's selected group. */
  groupId?: string | null
  model?: string
  readOnly: boolean
  focus: boolean
}

/** Sidebar groups (settings.groups), as main keeps them. */
export interface BridgeGroups {
  list(): SessionGroup[]
  /** By id, else by name. */
  find(selector: string): SessionGroup | undefined
  create(name: string, accountId: string): SessionGroup
  edit(id: string, patch: { name?: string; accountId?: string }): SessionGroup | null
  remove(id: string): boolean
}

/** The accounts of each CLI (settings.accounts + current selection). */
export interface BridgeAccounts {
  summary(): unknown
  /** `{ id: null }` = that CLI's default account; null = no such account. */
  resolve(provider: AccountProvider, selector: string): { id: string | null; label: string } | null
  setCurrent(provider: AccountProvider, id: string | null): void | Promise<void>
  /**
   * summary() with each Claude / Codex account marked `auth: 'ok' |
   * 'needsLogin' | 'unknown'` (setup.ts checkAccountAuth; runs the CLIs).
   */
  checkAuth?(): Promise<unknown>
}

export interface BridgeDeps {
  pty: BridgePty
  /** Ask the renderer to open a tab exactly as its own UI would; resolves with the session id. */
  openTab(req: OpenTabRequest): Promise<string>
  /** Ask the renderer to close a tab (so its sidebar entry goes away too). */
  closeTab(id: string): void
  /** Tell the renderer a tab got a new name. */
  renameTab?(id: string, name: string): void
  /** Tell the renderer a tab moved to another group. */
  moveTab?(id: string, groupId: string | null): void
  /** Restart a tab's CLI with another model (PtyManager.setModel). */
  setTabModel?(id: string, model: string): SessionInfo | null
  /** Restart a tab's CLI under another account of its CLI (null = the default). */
  setTabAccount?(id: string, accountId: string | null): SessionInfo | null | Promise<SessionInfo | null>
  /** Restart a tab's CLI in place, resuming its conversation (PtyManager.restart). */
  restartTab?(id: string): SessionInfo | null
  /** Restart a tab's CLI with read-only mode on or off (PtyManager.setReadOnly). */
  setTabReadOnly?(id: string, readOnly: boolean): SessionInfo | null
  /** Run a LAN sync of Skills with a paired device (LanSync), as 開始同步 does. */
  syncSkills?(deviceId: string): Promise<unknown>
  /** Run a PowerShell 5.1 command on THIS PC directly (local HTTP caller only). */
  localShell?(req: ShellRequest): Promise<ShellResult>
  /** Scheduled AI jobs (JobScheduler). */
  schedules?: {
    list(): ScheduledJob[]
    create(input: unknown, createdBy?: string): ScheduledJob
    delete(id: string): boolean
    toggle(id: string, enabled: boolean): ScheduledJob | null
    runNow(id: string): Promise<ScheduledJob | null>
  }
  groups?: BridgeGroups
  accounts?: BridgeAccounts
  /** Where `{port, token}` is published. */
  infoFile: string
  /** LAN control, when it is on (lan.ts). */
  lan?: () => BridgeLan | null
}

/** The slice of LanNode the HTTP server relays to. */
export interface BridgeLan {
  devices(): unknown[]
  call(deviceId: string, call: BridgeCall): Promise<unknown>
  startPairing(): unknown
  cancelPairing(): void
  pair(target: { deviceId?: string; address?: string }, code: string): Promise<unknown>
  shell(deviceId: string, params: { command?: unknown; cwd?: unknown; timeoutMs?: unknown }): Promise<unknown>
  pushFile?(deviceId: string, remotePath: string, data: Buffer): Promise<{ size: number; remotePath: string }>
  pullFile?(deviceId: string, remotePath: string): Promise<{ data: Buffer; size: number }>
}

export type BridgeKind =
  | 'list'
  | 'open'
  | 'input'
  | 'screen'
  | 'wait'
  | 'close'
  | 'rename'
  | 'move'
  | 'set-model'
  | 'set-account'
  | 'list-groups'
  | 'create-group'
  | 'rename-group'
  | 'delete-group'
  | 'list-accounts'
  | 'set-current-account'
  | 'wait-any'
  | 'restart'
  | 'log'
  | 'set-readonly'
  | 'sync-skills'
  | 'list-schedules'
  | 'create-schedule'
  | 'delete-schedule'
  | 'toggle-schedule'
  | 'run-schedule'

/** Calls that only look: allowed for this PC and every paired PC, on every tab. */
const READ_KINDS = new Set<BridgeKind>(['list', 'screen', 'wait', 'wait-any', 'log', 'list-groups', 'list-accounts', 'list-schedules'])
/** Calls that act on one tab: a paired PC needs allowWrite, except on its own tabs for these. */
const OWN_TAB_KINDS = new Set<BridgeKind>(['input', 'rename', 'close', 'move', 'set-model', 'set-account', 'restart', 'set-readonly'])
/** Calls that change this PC's groups, default accounts, or schedules: this PC, or a paired PC with allowWrite. */
const GLOBAL_KINDS = new Set<BridgeKind>([
  'create-group',
  'rename-group',
  'delete-group',
  'set-current-account',
  'create-schedule',
  'delete-schedule',
  'toggle-schedule',
  'run-schedule'
])

/** One bridge operation, whether it came over HTTP or from a paired PC. */
export interface BridgeCall {
  kind: BridgeKind
  /** The tab for tab calls; the group (id or name) for rename-group / delete-group. */
  id?: string
  body: Record<string, unknown>
  /** screen: how many lines. */
  lines?: number
  /** log: the offset to read from (default: where the last message was sent). */
  since?: number
  /** log: at most this many characters. */
  maxChars?: number
  /** list-accounts: also check whether each Claude / Codex account is signed in. */
  checkAuth?: boolean
}

/** Who is asking: this PC ('local') or a paired device (its id). */
export interface Caller {
  owner: string
  /** May open tabs that are not read-only. */
  allowWrite: boolean
  /** Shown in the tab name for a remote caller. */
  label?: string
}

export const LOCAL_CALLER: Caller = { owner: 'local', allowWrite: true }

// ---- pure helpers (unit-tested) ----

/**
 * Text to write so a TUI receives `text` as one paste, then Enter.
 *
 * Typing a multi-line message as raw keystrokes would submit at the first
 * newline. Bracketed paste (ESC[200~ … ESC[201~) is how a terminal tells the
 * program "this all arrived at once", and Claude Code, Codex and agy all treat
 * it as a single input. The Enter is returned separately: sent in the same
 * write, some TUIs fold it into the paste instead of submitting.
 */
/**
 * Single keys a caller may press, for the prompts a CLI shows before it takes
 * a message (trust this folder? allow this tool?) — a paste can't answer those.
 */
export const KEYS: Record<string, string> = {
  enter: '\r',
  esc: '\x1b',
  tab: '\t',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  // Interrupt a runaway answer / end a shell's input.
  'ctrl+c': '\x03',
  'ctrl+d': '\x04',
  y: 'y',
  n: 'n',
  '1': '1',
  '2': '2',
  '3': '3',
  '4': '4',
  '5': '5',
  '6': '6',
  '7': '7',
  '8': '8',
  '9': '9'
}

export function pasteSequence(text: string): { paste: string; submit: string } {
  // Already-cleaned text (exec's 'input' validates the cleaned form) comes
  // out unchanged: cleanPasteText is idempotent.
  return { paste: `\x1b[200~${cleanPasteText(text)}\x1b[201~`, submit: '\r' }
}

/**
 * The text exactly as it will land inside the paste: CRLF → LF, and any
 * bracketed-paste markers removed so a caller can't end the paste early.
 * Checks on the message (isCommandLine) must run on THIS, not the raw text:
 * `"\x1b[200~!cmd"` doesn't start with `!`, but after stripping it does.
 *
 * Repeated until nothing changes: one pass over `"\x1b[20\x1b[200~0~!cmd"`
 * removes the inner marker and thereby assembles a new outer one. A single
 * pass let that through validation and then turned into `!cmd` when
 * pasteSequence cleaned it again. At the fixed point the result is
 * idempotent, so cleaning it again (pasteSequence does) changes nothing.
 * CRLF goes in the same loop because stripping can also join `\r` + `\n`.
 */
export function cleanPasteText(text: string): string {
  let out = text
  for (;;) {
    // Matching the paste markers necessarily means matching ESC.
    // eslint-disable-next-line no-control-regex
    const next = out.replace(/\x1b\[20[01]~/g, '').replace(/\r\n/g, '\n')
    if (next === out) return out
    out = next
  }
}

/**
 * A message the CLI would treat as a command rather than something to answer.
 *
 * Claude Code and Codex run a line starting with `!` as a shell command on the
 * spot, without the model and outside plan mode or the sandbox (Claude itself
 * suggested `! Set-Content ...` when asked to write a file in a bridge tab), and
 * `/` opens slash commands such as /permissions that loosen the session. In a
 * read-only tab a bridge caller only gets to talk; in a writable one (the
 * user's own tabs, or one opened with readOnly false) there is nothing to
 * bypass, so commands go through (see exec's 'input').
 */
export function isCommandLine(text: string): boolean {
  return /^\s*[!/]/.test(text)
}

/** Trailing blank lines dropped, each line right-trimmed. */
export function tidyLines(lines: string[]): string[] {
  const out = lines.map((l) => l.replace(/\s+$/, ''))
  while (out.length && out[out.length - 1] === '') out.pop()
  return out
}

/**
 * The answer, from the lines a turn produced: everything after the CLI's echo
 * of the caller's message.
 *
 * `lines` should start where the cursor was just before the message was typed
 * (see AgentBridge.input), so nothing from earlier turns is in it. The echo is
 * then the first thing there, and it ends at the first line containing the
 * message's LAST non-empty line — a TUI may wrap or indent the echo, so this
 * matches a trimmed prefix rather than whole lines. Searching from the top
 * matters: an answer that quotes the message (「你說了…」) must not be
 * mistaken for the echo. No echo found → all of `lines`; returning too much
 * beats silently returning nothing.
 */
export function replyAfter(lines: string[], sent: string): string {
  const probe = sent
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .pop()
    ?.slice(0, 40)
  const at = probe ? lines.findIndex((l) => l.includes(probe)) : -1
  return dropInputBox(tidyLines(lines.slice(at + 1)))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n') // the empty rows of a screen the answer didn't fill
    .trim()
}

/** A CLI's empty input line: `>`, `›` or `❯`, alone or followed by placeholder text. */
const PROMPT_LINE = /^\s*[>›❯](\s|$)/
/** A line made only of box-drawing rules (the input box's borders). */
const RULE_LINE = /^[\s─━═╭╮╰╯│┃]*$/

/**
 * The answer without the input box drawn under it. Every CLI here redraws
 * its prompt (and a status line or two) below the answer, so the last prompt
 * line and everything after it is chrome, as are the rules framing it. Only
 * the LAST prompt line counts: a `>` quote inside the answer is followed by
 * more text, the box never is.
 */
export function dropInputBox(lines: string[]): string[] {
  let at = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (PROMPT_LINE.test(lines[i])) {
      at = i
      break
    }
  }
  if (at <= 0) return lines
  const out = lines.slice(0, at)
  while (out.length && RULE_LINE.test(out[out.length - 1])) out.pop()
  return out
}

/**
 * Whether the bottom of a tab's screen is a dialog waiting for a choice
 * (folder trust, a tool permission, a y/n) rather than an input box.
 *
 * baguette-link types a remote prompt and presses Enter. Into a dialog that
 * Enter is an ANSWER — it picks the highlighted option, which for Claude
 * Code's permission prompt is "Yes" — so a link device could approve a
 * command it was never allowed to run. Verified on the QA run: a prompt sent
 * to a tab showing the trust dialog dismissed it and the CLI quit. Link
 * tasks refuse to type while this is true; the user answers in baguette.
 */
export function waitingOnChoice(lines: string[]): boolean {
  const tail = lines.slice(-14).join('\n')
  return (
    /Enter to confirm|Esc to (?:cancel|exit)|Do you want to (?:proceed|make this edit|create|run|allow)|trust (?:this folder|the files)/i.test(tail) ||
    /^\s*[❯>›]\s*1\.\s*Yes\b/im.test(tail) ||
    /\((?:y\/n|Y\/n|y\/N)\)\s*$/m.test(tail) ||
    /^\s*Allow\b.*\?\s*$/im.test(tail)
  )
}

export type Route =
  | { kind: BridgeKind; id?: string; device?: string }
  | { kind: 'devices' }
  | { kind: 'pairing-start' }
  | { kind: 'pairing-stop' }
  | { kind: 'pair' }
  | { kind: 'local-shell' }
  | { kind: 'shell'; device: string }
  | { kind: 'push-file'; device: string }
  | { kind: 'pull-file'; device: string }
  | null

/** POST /v1/tabs/<id>/<action> → the call it is. */
const TAB_POST_ACTIONS: Record<string, BridgeKind> = {
  input: 'input',
  wait: 'wait',
  rename: 'rename',
  move: 'move',
  model: 'set-model',
  account: 'set-account',
  restart: 'restart',
  readonly: 'set-readonly'
}

/** A group named in a URL (id or name, percent-encoded), or null if unusable. */
function groupSegment(raw: string): string | null {
  let s: string
  try {
    s = decodeURIComponent(raw)
  } catch {
    return null
  }
  s = s.trim()
  // Control characters are refused, which means matching them.
  // eslint-disable-next-line no-control-regex
  return s && s !== '.' && s !== '..' && s.length <= 64 && !/[/\\\x00-\x1f]/.test(s) ? s : null
}

/**
 * `/v1/...` acts on this PC; `/v1/devices/<id>/...` on a paired one:
 * `tabs` (list, open, and per tab input / screen / wait / rename / move /
 * model / account / close), `groups` (list, create, `<group>/rename`,
 * delete — a group is named by id or name) and `accounts` (list,
 * `current` to change a CLI's default). `/v1/devices` lists the PCs,
 * `/v1/lan/pairing` shows / withdraws this PC's pairing code and
 * `/v1/lan/pair` pairs with another PC. `/v1/devices/<id>/shell` runs
 * PowerShell on a paired PC; there is no local one, since a caller on this
 * PC already has its own shell. Likewise `/v1/devices/<id>/files/push|pull`
 * copy a file between this PC and a paired one, and
 * `/v1/devices/<id>/sync/skills` runs a Skills sync with it. Per tab there
 * are also `restart`, `readonly` (POST) and `log` (GET, incremental text),
 * and `tabs/wait-any` waits for the first of several tabs to settle.
 */
export function parseRoute(method: string | undefined, path: string): Route {
  if (/^\/v1\/devices\/?$/.test(path)) return method === 'GET' ? { kind: 'devices' } : null
  if (/^\/v1\/shell\/?$/.test(path)) return method === 'POST' ? { kind: 'local-shell' } : null
  const sh = /^\/v1\/devices\/([\w-]+)\/shell\/?$/.exec(path)
  if (sh) return method === 'POST' ? { kind: 'shell', device: sh[1] } : null
  const fl = /^\/v1\/devices\/([\w-]+)\/files\/(push|pull)\/?$/.exec(path)
  if (fl) return method === 'POST' ? { kind: fl[2] === 'push' ? 'push-file' : 'pull-file', device: fl[1] } : null
  const sk = /^\/v1\/devices\/([\w-]+)\/sync\/skills\/?$/.exec(path)
  if (sk) return method === 'POST' ? { kind: 'sync-skills', device: sk[1] } : null

  const sc = /^\/v1(?:\/devices\/([\w-]+))?\/schedules(?:\/([\w-]+)(?:\/(toggle|run))?)?\/?$/.exec(path)
  if (sc) {
    const [, device, id, action] = sc
    const at = (r: { kind: BridgeKind; id?: string }): Route => (device ? { ...r, device } : r)
    if (!id) return method === 'GET' ? at({ kind: 'list-schedules' }) : method === 'POST' ? at({ kind: 'create-schedule' }) : null
    if (!action) return method === 'DELETE' ? at({ kind: 'delete-schedule', id }) : null
    if (action === 'toggle') return method === 'POST' ? at({ kind: 'toggle-schedule', id }) : null
    if (action === 'run') return method === 'POST' ? at({ kind: 'run-schedule', id }) : null
    return null
  }
  // Before the generic /tabs/<id>/<action>, which would read it as tab "wait-any".
  const wa = /^\/v1(?:\/devices\/([\w-]+))?\/tabs\/wait-any\/?$/.exec(path)
  if (wa) return method === 'POST' ? { kind: 'wait-any', ...(wa[1] ? { device: wa[1] } : {}) } : null
  if (/^\/v1\/lan\/pairing\/?$/.test(path)) {
    return method === 'POST' ? { kind: 'pairing-start' } : method === 'DELETE' ? { kind: 'pairing-stop' } : null
  }
  if (/^\/v1\/lan\/pair\/?$/.test(path)) return method === 'POST' ? { kind: 'pair' } : null

  const g = /^\/v1(?:\/devices\/([\w-]+))?\/groups(?:\/([^/]+)(?:\/(rename))?)?\/?$/.exec(path)
  if (g) {
    const [, device, rawId, action] = g
    const at = (r: { kind: BridgeKind; id?: string }): Route => (device ? { ...r, device } : r)
    if (!rawId) return method === 'GET' ? at({ kind: 'list-groups' }) : method === 'POST' ? at({ kind: 'create-group' }) : null
    const id = groupSegment(rawId)
    if (!id) return null
    if (action) return method === 'POST' ? at({ kind: 'rename-group', id }) : null
    return method === 'DELETE' ? at({ kind: 'delete-group', id }) : null
  }

  const a = /^\/v1(?:\/devices\/([\w-]+))?\/accounts(?:\/(current))?\/?$/.exec(path)
  if (a) {
    const [, device, current] = a
    const r: Route | null = current
      ? method === 'POST'
        ? { kind: 'set-current-account' }
        : null
      : method === 'GET'
        ? { kind: 'list-accounts' }
        : null
    return r && device ? { ...r, device } : r
  }

  const m = /^\/v1(?:\/devices\/([\w-]+))?\/tabs(?:\/([\w-]+)(?:\/(\w+))?)?\/?$/.exec(path)
  if (!m) return null
  const [, device, id, action] = m
  const at = (r: { kind: BridgeKind; id?: string }): Route => (device ? { ...r, device } : r)
  if (!id) return method === 'GET' ? at({ kind: 'list' }) : method === 'POST' ? at({ kind: 'open' }) : null
  if (!action) return method === 'DELETE' ? at({ kind: 'close', id }) : null
  if (action === 'screen') return method === 'GET' ? at({ kind: 'screen', id }) : null
  if (action === 'log') return method === 'GET' ? at({ kind: 'log', id }) : null
  const kind = Object.prototype.hasOwnProperty.call(TAB_POST_ACTIONS, action) ? TAB_POST_ACTIONS[action] : undefined
  if (!kind || method !== 'POST') return null
  return at({ kind, id })
}

// ---- headless mirror of each controlled tab ----

type HeadlessTerminal = {
  /** Asynchronous: parsing happens later; `done` fires once this chunk is in the buffer. */
  write(data: string, done?: () => void): void
  resize(cols: number, rows: number): void
  dispose(): void
  buffer: {
    active: {
      type: 'normal' | 'alternate'
      length: number
      baseY: number
      cursorY: number
      getLine(i: number): { translateToString(trim?: boolean): string } | undefined
    }
  }
}
type HeadlessModule = {
  Terminal: new (opts: Record<string, unknown>) => HeadlessTerminal
}

let headless: HeadlessModule | null = null
function loadHeadless(): HeadlessModule {
  // Same lazy-require pattern as node-pty: a CJS package, loaded on first use.
  if (!headless) headless = createRequire(import.meta.url)('@xterm/headless') as HeadlessModule
  return headless
}

interface Controlled {
  id: string
  provider: Provider
  name: string
  /** Caller.owner of whoever opened it; USER_OWNER for a tab the user opened. */
  owner: string
  readOnly: boolean
  term: HeadlessTerminal
  lastOutput: number
  outputSince: number
  exited: boolean
  createdAt: number
  /** The latest MAX_LOG_CHARS of the tab's output, escape sequences stripped. */
  logText: string
  /** Stripped characters seen in total: the offset just past the end of logText. */
  logOffset: number
  /** logOffset when the last message or key was sent: where `log` reads from by default. */
  lastTurnOffset: number
  /** When the last message or key was sent (0 = never through the bridge). */
  lastInputAt: number
}

const MAX_BODY = 1_000_000
/** How much stripped output each tab keeps for `log`. */
const MAX_LOG_CHARS = 512 * 1024

/**
 * Strip ANSI CSI/OSC escape sequences — the same as pty-manager's, so `log`
 * reads as text. Per chunk: a sequence split across two chunks leaves a
 * stray fragment, which is acceptable for a log an AI reads.
 */
export function stripAnsi(data: string): string {
  // Matching escape sequences necessarily means matching control characters.
  /* eslint-disable no-control-regex */
  return data
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
  /* eslint-enable no-control-regex */
}
const SCROLLBACK = 5000
/** Controlled.owner of a tab nobody opened through the bridge. */
const USER_OWNER = 'user'

export class AgentBridge {
  private server: Server | null = null
  private token = ''
  private tabs = new Map<string, Controlled>()
  /** Tab display names the renderer told us (setTabName), so the list matches the sidebar. */
  private names = new Map<string, string>()
  /** Tab id → sidebar group id (null = 未分組), as the renderer reports it. */
  private tabGroups = new Map<string, string | null>()

  constructor(private readonly deps: BridgeDeps) {
    deps.pty.on('output', ({ id, data }) => {
      const t = this.tabs.get(id)
      if (t) {
        t.term.write(data)
        t.exited = false // output after an exit means the tab was restarted
        t.lastOutput = Date.now()
        t.outputSince++
        const stripped = stripAnsi(data)
        if (stripped) {
          t.logText = (t.logText + stripped).slice(-MAX_LOG_CHARS)
          t.logOffset += stripped.length
        }
        return
      }
      // A tab we haven't mirrored yet (the user opened it). Its backlog
      // already holds `data` — pty-manager appends before emitting — so
      // seeding from the backlog covers this chunk; writing it again would
      // print it twice.
      const info = this.deps.pty.list().find((s) => s.id === id)
      if (!info) return
      const nt = this.ensureTracked(info)
      nt.lastOutput = Date.now()
      nt.outputSince++
    })
    deps.pty.on('resize', ({ id, cols, rows }) => this.tabs.get(id)?.term.resize(cols, rows))
    deps.pty.on('exit', ({ id }) => {
      const t = this.tabs.get(id)
      if (t) t.exited = true
    })
  }

  start(): Promise<void> {
    if (this.server) return Promise.resolve()
    this.token = randomBytes(32).toString('hex')
    const server = createServer((req, res) => void this.handle(req, res))
    this.server = server
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        const port = typeof addr === 'object' && addr ? addr.port : 0
        writeFileAtomic(
          this.deps.infoFile,
          JSON.stringify({ port, token: this.token, pid: process.pid, version: 1 }, null, 2)
        )
        log.info(`agent bridge listening on 127.0.0.1:${port}`)
        resolve()
      })
    })
  }

  stop(): void {
    this.server?.close()
    this.server = null
    try {
      unlinkSync(this.deps.infoFile)
    } catch {
      /* never written, or already gone */
    }
    for (const t of this.tabs.values()) t.term.dispose()
    this.tabs.clear()
  }

  /** Forget a tab the user closed by hand. */
  forget(id: string): void {
    this.tabs.get(id)?.term.dispose()
    this.tabs.delete(id)
    this.names.delete(id)
    this.tabGroups.delete(id)
  }

  /** The renderer renamed a tab (sidebar or bridge); '' = back to the default name. */
  setTabName(id: string, name: string): void {
    const label = name.trim().slice(0, 60)
    if (label) this.names.set(id, label)
    else this.names.delete(id)
    const t = this.tabs.get(id)
    if (t) t.name = label || t.provider
  }

  /** The renderer filed a tab under a group (null = 未分組). */
  setTabGroup(id: string, groupId: string | null): void {
    this.tabGroups.set(id, groupId)
  }

  /**
   * The mirror of a live tab, created on first sight. Seeded with everything
   * the tab printed so far (its backlog), at its current size.
   */
  private ensureTracked(info: SessionInfo): Controlled {
    const have = this.tabs.get(info.id)
    if (have) return have
    const size = this.deps.pty.sizeOf(info.id) ?? { cols: 80, rows: 24 }
    const term = new (loadHeadless().Terminal)({
      cols: size.cols,
      rows: size.rows,
      scrollback: SCROLLBACK,
      allowProposedApi: true
    })
    const backlog = this.deps.pty.backlogOf(info.id)
    term.write(backlog)
    const strippedBacklog = stripAnsi(backlog)
    const t: Controlled = {
      id: info.id,
      provider: info.provider,
      name: this.names.get(info.id) ?? info.provider,
      owner: USER_OWNER,
      readOnly: info.readOnly === true,
      term,
      lastOutput: Date.now(),
      outputSince: 0,
      exited: info.status === 'exited' || info.status === 'error',
      createdAt: Date.now(),
      logText: strippedBacklog.slice(-MAX_LOG_CHARS),
      logOffset: strippedBacklog.length,
      lastTurnOffset: strippedBacklog.length,
      lastInputAt: 0
    }
    this.tabs.set(info.id, t)
    return t
  }

  /**
   * Mirror every live tab before answering, so one that has been silent
   * since the bridge started (or since stop()) is listed too. Tabs missing
   * from pty.list() are left alone: they are dropped by forget() when closed.
   */
  private syncFromPty(): void {
    for (const info of this.deps.pty.list()) this.ensureTracked(info)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    }
    try {
      // A page in a browser could reach 127.0.0.1 too; it can't add this
      // header without a CORS preflight we never answer, and any request
      // carrying an Origin is refused outright.
      if (req.headers.origin || req.headers.authorization !== `Bearer ${this.token}`) {
        return send(401, { error: 'unauthorized' })
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const route = parseRoute(req.method, url.pathname)
      if (!route) return send(404, { error: 'no such endpoint' })
      const body = req.method === 'POST' ? await readJson(req) : {}

      if (route.kind === 'local-shell') {
        if (!this.deps.localShell) throw new HttpError(501, 'local PowerShell is not available')
        const command = typeof body.command === 'string' ? body.command : ''
        if (!command.trim() || command.length > MAX_COMMAND) {
          throw new HttpError(400, `command must be a non-empty string up to ${MAX_COMMAND} characters`)
        }
        let cwd: string | undefined
        if (body.cwd !== undefined && body.cwd !== null && body.cwd !== '') {
          if (typeof body.cwd !== 'string' || !body.cwd.trim() || body.cwd.length > 1000 || body.cwd.includes('\0')) {
            throw new HttpError(400, 'cwd must be a non-empty path of at most 1000 characters')
          }
          cwd = body.cwd
        }
        const timeoutMs = clampInt(body.timeoutMs, 1000, SHELL_TIMEOUT_MAX_MS, SHELL_TIMEOUT_DEFAULT_MS)
        return send(200, await this.deps.localShell({ command, ...(cwd ? { cwd } : {}), timeoutMs }))
      }

      if (
        route.kind === 'devices' ||
        route.kind === 'pairing-start' ||
        route.kind === 'pairing-stop' ||
        route.kind === 'pair' ||
        route.kind === 'shell' ||
        route.kind === 'push-file' ||
        route.kind === 'pull-file'
      ) {
        const lan = this.deps.lan?.() ?? null
        if (!lan) throw new HttpError(409, 'LAN control is off (baguette → 內網裝置 → 啟用)')
        if (route.kind === 'devices') return send(200, { devices: lan.devices() })
        if (route.kind === 'push-file') return send(200, await this.pushFile(lan, route.device, body))
        if (route.kind === 'pull-file') return send(200, await this.pullFile(lan, route.device, body))
        if (route.kind === 'shell') {
          return send(200, await lan.shell(route.device, { command: body.command, cwd: body.cwd, timeoutMs: body.timeoutMs }))
        }
        if (route.kind === 'pairing-start') return send(200, lan.startPairing())
        if (route.kind === 'pairing-stop') {
          lan.cancelPairing()
          return send(200, { stopped: true })
        }
        const target = {
          deviceId: typeof body.device === 'string' ? body.device : undefined,
          address: typeof body.address === 'string' ? body.address : undefined
        }
        return send(200, await lan.pair(target, typeof body.code === 'string' ? body.code : String(body.code ?? '')))
      }

      const q = url.searchParams
      const since = q.get('since')
      const maxChars = q.get('maxChars')
      const call: BridgeCall = {
        kind: route.kind,
        id: route.id,
        body,
        lines: clampInt(q.get('lines'), 1, SCROLLBACK, 60),
        ...(since !== null && since !== '' && Number.isFinite(Number(since)) ? { since: Number(since) } : {}),
        ...(maxChars !== null && maxChars !== '' && Number.isFinite(Number(maxChars)) ? { maxChars: Number(maxChars) } : {}),
        ...(/^(1|true)$/i.test(q.get('checkAuth') ?? '') ? { checkAuth: true } : {})
      }
      // A Skills sync is run by THIS PC with the device (LanSync plans it
      // here), not something to forward for the other PC to do.
      if (route.kind === 'sync-skills') {
        return send(200, await this.exec({ ...call, id: route.device }, LOCAL_CALLER))
      }
      if (route.device) {
        const lan = this.deps.lan?.() ?? null
        if (!lan) throw new HttpError(409, 'LAN control is off (baguette → 內網裝置 → 啟用)')
        return send(200, await lan.call(route.device, call))
      }
      return send(200, await this.exec(call, LOCAL_CALLER))
    } catch (e) {
      const status = typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : 500
      if (status === 500) log.error(`agent bridge: ${describeError(e)}`)
      send(status, { error: e instanceof Error ? e.message : String(e) })
    }
  }

  /** One bridge operation for `caller`; throws HttpError for the caller's mistakes. */
  async exec(call: BridgeCall, caller: Caller): Promise<unknown> {
    const { body } = call
    if (GLOBAL_KINDS.has(call.kind)) this.mayChangeSettings(caller)
    switch (call.kind) {
      case 'list': {
        this.syncFromPty()
        // In the order the tabs were created (pty.list()), not the order
        // the bridge happened to first see them in.
        const order = new Map(this.deps.pty.list().map((s, i) => [s.id, i]))
        const at = (id: string): number => order.get(id) ?? Number.MAX_SAFE_INTEGER
        const tabs = [...this.tabs.values()].sort((x, y) => at(x.id) - at(y.id))
        return { tabs: tabs.map((t) => this.describe(t, caller)) }
      }
      case 'open':
        return this.open(body, caller)
      case 'close': {
        const t = this.mustGet(call.id, caller, call.kind)
        this.deps.closeTab(t.id)
        this.forget(t.id)
        return { closed: t.id }
      }
      case 'rename': {
        const t = this.mustGet(call.id, caller, call.kind)
        const name = typeof body.name === 'string' ? body.name.trim().slice(0, 60) : ''
        if (!name) throw new HttpError(400, 'name is required')
        this.setTabName(t.id, name)
        this.deps.renameTab?.(t.id, name)
        return this.describe(t, caller)
      }
      case 'move': {
        const t = this.mustGet(call.id, caller, call.kind)
        // `in`, not `??`: an explicit `group: null` means 未分組.
        const groupId = this.groupFromBody('group' in body ? body.group : body.groupId, true)
        if (groupId === undefined) throw new HttpError(400, 'group is required (a group id or name, or null for 未分組)')
        this.setTabGroup(t.id, groupId)
        this.deps.moveTab?.(t.id, groupId)
        return this.describe(t, caller)
      }
      case 'set-model': {
        const t = this.mustGet(call.id, caller, call.kind)
        if (typeof body.model !== 'string') {
          throw new HttpError(400, 'model is required: a model name such as opus, sonnet, gpt-5-codex, or "" for the CLI default')
        }
        // '' clears the override (PtyManager.setModel), back to the CLI's default.
        const model = body.model.trim()
        if (model !== '' && !MODEL_NAME_RE.test(model)) {
          throw new HttpError(400, 'model must be a model name such as opus, sonnet, gpt-5-codex, or "" for the CLI default')
        }
        if (t.provider !== 'claude' && t.provider !== 'codex' && t.provider !== 'antigravity') {
          throw new HttpError(400, `${t.provider} tabs have no model to switch`)
        }
        if (!this.deps.setTabModel) throw new HttpError(501, 'switching models is not available')
        if (!this.deps.setTabModel(t.id, model)) throw new HttpError(404, `tab ${t.id} is closed`)
        return this.describe(t, caller)
      }
      case 'set-account': {
        const t = this.mustGet(call.id, caller, call.kind)
        if (!isAccountProvider(t.provider)) throw new HttpError(400, `${t.provider} tabs have no accounts to switch`)
        const acct = this.accountFromBody(t.provider, body.account ?? body.accountId)
        if (!acct) throw new HttpError(400, 'account is required (an account id or label, or "default")')
        if (!this.deps.setTabAccount) throw new HttpError(501, 'switching accounts is not available')
        if (!(await this.deps.setTabAccount(t.id, acct.id))) throw new HttpError(404, `tab ${t.id} is closed`)
        return { ...this.describe(t, caller), account: acct }
      }
      case 'list-groups': {
        this.syncFromPty()
        const groups = this.groupsDep().list()
        const count = (id: string | null): number => [...this.tabs.keys()].filter((k) => (this.tabGroups.get(k) ?? null) === id).length
        return {
          groups: groups.map((g) => ({ id: g.id, name: g.name, accountId: g.accountId, tabs: count(g.id) })),
          ungroupedTabs: count(null)
        }
      }
      case 'create-group': {
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        if (!name) throw new HttpError(400, 'name is required')
        const acct = this.accountFromBody('claude', body.account ?? body.accountId)
        return { group: this.groupsDep().create(name, acct?.id ?? 'default') }
      }
      case 'rename-group': {
        const g = this.mustGroup(call.id)
        const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined
        const acct = this.accountFromBody('claude', body.account ?? body.accountId)
        if (name === undefined && !acct) throw new HttpError(400, 'give a new name, an account, or both')
        const next = this.groupsDep().edit(g.id, { name, accountId: acct ? (acct.id ?? 'default') : undefined })
        if (!next) throw new HttpError(404, `no group ${call.id}`)
        return { group: next }
      }
      case 'delete-group': {
        const g = this.mustGroup(call.id)
        this.groupsDep().remove(g.id)
        // Its tabs move to the first group left (the renderer re-files them).
        const fallback = this.groupsDep().list()[0]?.id ?? null
        for (const [k, v] of this.tabGroups) if (v === g.id) this.tabGroups.set(k, fallback)
        return { deleted: g.id }
      }
      case 'list-accounts': {
        const accounts = this.accountsDep()
        if ((call.checkAuth === true || body.checkAuth === true) && accounts.checkAuth) {
          return { accounts: await accounts.checkAuth() }
        }
        return { accounts: accounts.summary() }
      }
      case 'set-current-account': {
        const provider = body.provider ?? 'claude'
        if (!isAccountProvider(provider)) throw new HttpError(400, 'provider must be claude, codex, copilot or antigravity')
        const acct = this.accountFromBody(provider, body.account ?? body.accountId)
        if (!acct) throw new HttpError(400, 'account is required (an account id or label, or "default")')
        await this.accountsDep().setCurrent(provider, acct.id)
        return { provider, account: acct }
      }
      case 'screen': {
        const t = this.mustGet(call.id, caller, call.kind)
        const lines = clampInt(call.lines ?? body.lines, 1, SCROLLBACK, 60)
        return { ...this.describe(t, caller), screen: (await this.screen(t, lines)).join('\n') }
      }
      case 'input': {
        const t = this.mustGet(call.id, caller, call.kind)
        if (typeof body.key === 'string') {
          const seq = KEYS[body.key]
          if (!seq) throw new HttpError(400, `key must be one of ${Object.keys(KEYS).join(', ')}`)
          if (t.exited) throw new HttpError(409, `tab ${t.id} has exited`)
          t.lastTurnOffset = t.logOffset
          this.deps.pty.write(t.id, seq)
          t.lastInputAt = Date.now()
          const waited = await this.waitQuiet(t, { quietMs: 1500, startMs: 5000, ...body })
          return { ...this.describe(t, caller), ...waited, screen: (await this.screen(t, 60)).join('\n') }
        }
        // Validated and sent as cleaned: the check sees what the CLI will see.
        const text = typeof body.text === 'string' ? cleanPasteText(body.text) : ''
        if (!text) throw new HttpError(400, 'text (or key) is required')
        // Only a read-only tab has something for `!` / `/` to escape from.
        if (t.readOnly && isCommandLine(text)) {
          throw new HttpError(400, 'messages to a read-only tab may not start with ! or / (shell and slash commands bypass read-only)')
        }
        // Where this turn starts, so the reply can't include earlier turns.
        const from = await this.cursorLine(t)
        await this.type(t, text, body.submit !== false)
        // Fire and forget: collect the answer later with wait-any / log
        // (whose default `since` is this same offset).
        if (body.wait === false) return { sent: true, sinceOffset: t.lastTurnOffset }
        const waited = await this.waitQuiet(t, body)
        return { ...this.describe(t, caller), ...waited, reply: replyAfter(await this.linesFrom(t, from), text) }
      }
      case 'wait': {
        const t = this.mustGet(call.id, caller, call.kind)
        const waited = await this.waitQuiet(t, body, true)
        return { ...this.describe(t, caller), ...waited, screen: (await this.screen(t, 60)).join('\n') }
      }
      case 'wait-any':
        return this.waitAny(body, caller)
      case 'log': {
        const t = this.mustGet(call.id, caller, call.kind)
        const earliest = t.logOffset - t.logText.length
        const reqSince =
          typeof call.since === 'number' && Number.isFinite(call.since) ? Math.max(0, Math.floor(call.since)) : t.lastTurnOffset
        const maxChars = clampInt(call.maxChars ?? body.maxChars, 100, 100_000, 20_000)
        const startIdx = Math.max(0, reqSince - earliest)
        const slice = t.logText.slice(startIdx, startIdx + maxChars)
        const actualSince = earliest + startIdx
        return {
          ...this.describe(t, caller),
          since: reqSince,
          actualSince,
          nextOffset: actualSince + slice.length,
          latestOffset: t.logOffset,
          // What was asked for has already scrolled out of the kept log.
          truncated: reqSince < earliest,
          hasMore: actualSince + slice.length < t.logOffset,
          text: slice
        }
      }
      case 'restart': {
        const t = this.mustGet(call.id, caller, call.kind)
        if (!this.deps.restartTab) throw new HttpError(501, 'restarting tabs is not available')
        const info = this.deps.restartTab(t.id)
        if (!info) throw new HttpError(404, `tab ${t.id} is closed`)
        t.exited = info.status === 'exited' || info.status === 'error'
        t.lastInputAt = Date.now()
        const waited =
          body.wait !== false
            ? await this.waitQuiet(t, { quietMs: 1500, startMs: 10_000, timeoutMs: 30_000, ...body }, true)
            : undefined
        return { ...this.describe(t, caller), ready: waited?.settled ?? true }
      }
      case 'set-readonly': {
        const t = this.mustGet(call.id, caller, call.kind)
        if (typeof body.readOnly !== 'boolean') throw new HttpError(400, 'readOnly must be true or false')
        // Lifting read-only is opening up the tab: the same permission as
        // opening a writable one.
        if (body.readOnly === false && !caller.allowWrite) throw new HttpError(403, 'this PC only allows read-only tabs')
        if (t.provider === 'shell') throw new HttpError(400, 'shell tabs do not support readOnly mode')
        if (t.readOnly === body.readOnly) return this.describe(t, caller)
        if (!this.deps.setTabReadOnly) throw new HttpError(501, 'switching read-only mode is not available')
        const info = this.deps.setTabReadOnly(t.id, body.readOnly)
        if (!info) throw new HttpError(404, `tab ${t.id} is closed`)
        t.readOnly = body.readOnly
        t.exited = false
        t.lastInputAt = Date.now()
        if (body.wait !== false) await this.waitQuiet(t, { quietMs: 1500, startMs: 10_000, timeoutMs: 30_000 }, true)
        return this.describe(t, caller)
      }
      case 'sync-skills': {
        // Only this PC starts a sync; a paired PC can't make this one sync
        // with some third PC.
        if (!this.isLocal(caller)) throw new HttpError(403, 'only this PC can start a sync')
        const device = call.id ?? (typeof body.device === 'string' ? body.device : '')
        if (!device) throw new HttpError(400, 'device is required')
        if (!this.deps.syncSkills) throw new HttpError(501, 'skills sync is not available')
        const result = await this.deps.syncSkills(device)
        return { ok: true, device, ...(result && typeof result === 'object' ? (result as Record<string, unknown>) : {}) }
      }
      case 'list-schedules': {
        if (!this.deps.schedules) throw new HttpError(501, 'schedules are not available')
        return { schedules: this.deps.schedules.list() }
      }
      case 'create-schedule': {
        if (!this.deps.schedules) throw new HttpError(501, 'schedules are not available')
        try {
          return { schedule: this.deps.schedules.create(body, caller.owner) }
        } catch (e) {
          throw new HttpError(400, e instanceof Error ? e.message : String(e))
        }
      }
      case 'delete-schedule': {
        if (!this.deps.schedules) throw new HttpError(501, 'schedules are not available')
        if (!call.id || !this.deps.schedules.delete(call.id)) throw new HttpError(404, `no schedule ${call.id ?? ''}`)
        return { deleted: call.id }
      }
      case 'toggle-schedule': {
        if (!this.deps.schedules) throw new HttpError(501, 'schedules are not available')
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false')
        const updated = call.id ? this.deps.schedules.toggle(call.id, body.enabled) : null
        if (!updated) throw new HttpError(404, `no schedule ${call.id ?? ''}`)
        return { schedule: updated }
      }
      case 'run-schedule': {
        if (!this.deps.schedules) throw new HttpError(501, 'schedules are not available')
        if (!call.id) throw new HttpError(404, 'no schedule id')
        let ran: ScheduledJob | null
        try {
          ran = await this.deps.schedules.runNow(call.id)
        } catch (e) {
          throw new HttpError(409, e instanceof Error ? e.message : String(e))
        }
        if (!ran) throw new HttpError(404, `no schedule ${call.id}`)
        return { schedule: ran }
      }
    }
  }

  /**
   * Wait for the first of several tabs to settle, for an AI that sent work
   * to each with `wait: false` and wants whichever answers first.
   *
   * A tab counts as settled when it exited, or when it has been quiet for
   * quietMs AND either its last output came after the last message sent to it
   * (it already answered — possibly before this call even started, which a
   * plain "new output since now" check would wait for forever) or startMs
   * passed without it starting (nothing is coming).
   */
  private async waitAny(body: Record<string, unknown>, caller: Caller): Promise<unknown> {
    const ids = body.tabs
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 20 || !ids.every((x) => typeof x === 'string')) {
      throw new HttpError(400, 'tabs must be a list of 1 to 20 tab ids')
    }
    const tabs = [...new Set(ids as string[])].map((id) => this.mustGet(id, caller, 'wait-any'))
    const quietMs = clampInt(body.quietMs, 300, 60_000, 4000)
    const timeoutMs = clampInt(body.timeoutMs, 1000, 3_600_000, 600_000)
    const startMs = clampInt(body.startMs, 500, 600_000, 30_000)
    const t0 = Date.now()
    let winner: Controlled | null
    for (;;) {
      const now = Date.now()
      winner =
        tabs.find(
          (t) =>
            t.exited ||
            (now - t.lastOutput >= quietMs && (t.lastOutput >= t.lastInputAt || now - t0 >= startMs))
        ) ?? null
      if (winner || now - t0 >= timeoutMs) break
      await sleep(200)
    }
    return {
      settled: winner !== null,
      waitedMs: Date.now() - t0,
      winner: winner ? { ...this.describe(winner, caller), screen: (await this.screen(winner, 60)).join('\n') } : null,
      tabs: tabs.map((t) => this.describe(t, caller))
    }
  }

  /** POST /v1/devices/<id>/files/push: a local file to a paired PC. */
  private async pushFile(lan: BridgeLan, device: string, body: Record<string, unknown>): Promise<unknown> {
    if (!lan.pushFile) throw new HttpError(501, 'file transfer is not available')
    const localPath = resolvePath(filePathFromBody(body.localPath, 'localPath'))
    const remotePath = filePathFromBody(body.remotePath, 'remotePath')
    if (!existsSync(localPath) || !statSync(localPath).isFile()) throw new HttpError(404, `no file ${localPath}`)
    if (statSync(localPath).size > MAX_LAN_FILE_BYTES) throw new HttpError(413, 'file exceeds 16MB limit')
    const r = await lan.pushFile(device, remotePath, readFileSync(localPath))
    return { ok: true, size: r.size, localPath, remotePath: r.remotePath }
  }

  /** POST /v1/devices/<id>/files/pull: a paired PC's file to a local path. */
  private async pullFile(lan: BridgeLan, device: string, body: Record<string, unknown>): Promise<unknown> {
    if (!lan.pullFile) throw new HttpError(501, 'file transfer is not available')
    const remotePath = filePathFromBody(body.remotePath, 'remotePath')
    const localPath = resolvePath(filePathFromBody(body.localPath, 'localPath'))
    const { data, size } = await lan.pullFile(device, remotePath)
    mkdirSync(dirname(localPath), { recursive: true })
    const tmp = `${localPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
      writeFileSync(tmp, data)
      renameSync(tmp, localPath)
    } catch (e) {
      try {
        unlinkSync(tmp)
      } catch {
        /* never created */
      }
      throw e
    }
    return { ok: true, size, localPath, remotePath }
  }

  // ---- baguette-link (link-server.ts) ----
  // Link devices never get a Caller of their own on exec(): what they may see
  // is decided by link-policy.ts per account, which is stricter than the
  // PC-to-PC rules above. These give that layer the raw facts and the one
  // action it needs.

  /** Every live tab with the facts link-policy needs. */
  linkTabs(): { id: string; name: string; provider: Provider; accountId?: string; exited: boolean; lastOutput: number }[] {
    this.syncFromPty()
    const infos = new Map(this.deps.pty.list().map((s, i) => [s.id, { s, i }]))
    return [...this.tabs.values()]
      .sort((a, b) => (infos.get(a.id)?.i ?? 1e9) - (infos.get(b.id)?.i ?? 1e9))
      .map((t) => ({
        id: t.id,
        name: t.name,
        provider: t.provider,
        accountId: infos.get(t.id)?.s.accountId ?? undefined,
        exited: t.exited || !infos.has(t.id),
        lastOutput: t.lastOutput
      }))
  }

  /**
   * Type a prompt into a tab and wait for its answer: `input` with longer
   * windows. A link task may think for minutes and nobody watches the
   * spinner, so 8 s of silence ends it rather than 4.
   */
  async runPrompt(id: string, text: string): Promise<{ result: string; settled: boolean }> {
    const r = (await this.exec(
      { kind: 'input', id, body: { text, quietMs: 8000, startMs: 120_000, timeoutMs: 3_600_000 } },
      { owner: 'link', allowWrite: true, label: 'link' }
    )) as { reply?: string; settled?: boolean }
    return { result: r.reply ?? '', settled: r.settled === true }
  }

  /** The tab's screen bottom is a dialog (see waitingOnChoice); link tasks must not type into it. */
  async waitingOnChoice(id: string): Promise<boolean> {
    this.syncFromPty()
    const t = this.tabs.get(id)
    if (!t) return false
    return waitingOnChoice(await this.screen(t, 20))
  }

  /** Whether the tab's CLI has exited (or the tab is gone). */
  tabExited(id: string): boolean {
    this.syncFromPty()
    const t = this.tabs.get(id)
    return !t || t.exited
  }

  async tailLines(id: string, n: number): Promise<string[]> {
    this.syncFromPty()
    const t = this.tabs.get(id)
    if (!t) throw new HttpError(404, `no tab ${id}`)
    return this.screen(t, n)
  }

  private isLocal(caller: Caller): boolean {
    return caller.owner === LOCAL_CALLER.owner
  }

  /** Group and default-account changes: this PC, or a paired PC with allowWrite. */
  private mayChangeSettings(caller: Caller): void {
    if (this.isLocal(caller) || caller.allowWrite === true) return
    throw new HttpError(403, 'this PC only allows you to read; enable 可寫入 in 內網裝置 to manage its groups and accounts')
  }

  /**
   * Whether `caller` may do `kind` to tab `t`. Reading: everyone. Acting:
   * this PC always; a paired PC with allowWrite, or on a tab it opened itself
   * (typing, renaming, moving, re-model, re-account, closing — that tab is
   * its own; only this PC's groups and default accounts stay gated).
   */
  private mayAct(kind: BridgeKind, t: Controlled, caller: Caller): void {
    if (READ_KINDS.has(kind) || this.isLocal(caller) || caller.allowWrite === true) return
    if (OWN_TAB_KINDS.has(kind) && t.owner === caller.owner) return
    throw new HttpError(403, 'this PC only allows you to read tabs; enable 可寫入 in 內網裝置 to control other tabs')
  }

  private groupsDep(): BridgeGroups {
    if (!this.deps.groups) throw new HttpError(501, 'groups are not available')
    return this.deps.groups
  }

  private accountsDep(): BridgeAccounts {
    if (!this.deps.accounts) throw new HttpError(501, 'accounts are not available')
    return this.deps.accounts
  }

  private mustGroup(selector: string | undefined): SessionGroup {
    const g = selector ? this.groupsDep().find(selector) : undefined
    if (!g) throw new HttpError(404, `no group ${selector ?? ''}; see GET /v1/groups`)
    return g
  }

  /**
   * A group named in a request body: its id, null for 未分組 (when
   * `allowNull`), or undefined when none was given. An unknown name is the
   * caller's mistake, not a reason to guess.
   */
  private groupFromBody(value: unknown, allowNull: boolean): string | null | undefined {
    if (value === undefined) return undefined
    if (value === null || (typeof value === 'string' && /^(|null|未分組|ungrouped)$/i.test(value.trim()))) {
      if (allowNull) return null
      throw new HttpError(400, 'group must be a group id or name')
    }
    if (typeof value !== 'string') throw new HttpError(400, 'group must be a group id or name')
    return this.mustGroup(value).id
  }

  /** An account named in a request body, or null when none was given. */
  private accountFromBody(provider: AccountProvider, value: unknown): { id: string | null; label: string } | null {
    if (value === undefined || value === null) return null
    if (typeof value !== 'string') throw new HttpError(400, 'account must be an account id or label')
    const hit = this.accountsDep().resolve(provider, value)
    if (!hit) throw new HttpError(404, `no ${provider} account "${value}"; see GET /v1/accounts`)
    return hit
  }

  private async open(body: Record<string, unknown>, caller: Caller): Promise<unknown> {
    const provider = PROVIDERS.find((p) => p === body.provider)
    if (!provider) throw new HttpError(400, `provider must be one of ${PROVIDERS.join(', ')}`)
    // A shell has no read-only mode (no plan mode, no sandbox): a shell tab
    // is a writable tab by nature, so it must be asked for as one.
    if (provider === 'shell' && body.readOnly !== false) {
      throw new HttpError(400, 'shell tabs cannot be read-only (pass readOnly: false)')
    }
    // Read-only unless the caller explicitly asks otherwise — and only a
    // caller this PC allows may ask (a paired PC needs allowWrite).
    const readOnly = body.readOnly !== false
    if (!readOnly && !caller.allowWrite) {
      throw new HttpError(403, 'this PC only allows you read-only tabs (內網裝置 → 允許開可寫入的分頁)')
    }
    const isShell = provider === 'shell'
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 40) : provider
    // Where and how: all optional, all checked before anything opens.
    const groupId = this.groupFromBody('group' in body ? body.group : body.groupId, true)
    let accountId: string | undefined
    // A shell has neither accounts nor models: those fields are ignored.
    const acctSel = isShell ? undefined : (body.account ?? body.accountId)
    if (acctSel !== undefined && acctSel !== null) {
      if (!isAccountProvider(provider)) throw new HttpError(400, `${provider} has no accounts to choose from`)
      accountId = this.accountFromBody(provider, acctSel)?.id ?? 'default'
    }
    let model: string | undefined
    if (!isShell && body.model !== undefined && body.model !== null && body.model !== '') {
      model = typeof body.model === 'string' ? body.model.trim() : ''
      if (!MODEL_NAME_RE.test(model)) throw new HttpError(400, 'model must be a model name such as opus, sonnet, gpt-5-codex')
      if (provider === 'copilot') throw new HttpError(400, 'copilot tabs take no model')
    }
    const label = caller.label ? `${caller.label.slice(0, 20)}／${name}` : name
    const id = await this.deps.openTab({
      provider,
      // A remote caller's tabs say whose they are, for whoever sits at this PC.
      name: label,
      cwd: typeof body.cwd === 'string' && body.cwd ? body.cwd : undefined,
      accountId,
      ...(groupId !== undefined ? { groupId } : {}),
      ...(model ? { model } : {}),
      readOnly,
      // Always brought to the front: watching is the point.
      focus: true
    })
    const size = this.deps.pty.sizeOf(id) ?? { cols: 80, rows: 24 }
    log.info(`agent bridge: opened ${id} at ${size.cols}x${size.rows}`)
    // The output listener may already have mirrored it as a user tab (its
    // banner can arrive before openTab resolves); either way it is ours now.
    // Output produced before we got here (the CLI's banner) is in the backlog.
    const info = this.deps.pty.list().find((s) => s.id === id) ?? {
      id,
      provider,
      cwd: '',
      status: 'running' as const,
      ...(readOnly ? { readOnly: true } : {})
    }
    const t = this.ensureTracked(info)
    t.owner = caller.owner
    t.readOnly = readOnly
    t.name = label
    this.names.set(id, label)
    if (groupId !== undefined) this.tabGroups.set(id, groupId)
    // A fresh CLI needs a moment to draw its input box before it can take a paste.
    const ready = await this.waitQuiet(t, { quietMs: 1500, timeoutMs: 60_000, startMs: 15_000 }, true)
    return { ...this.describe(t, caller), ready: ready.settled }
  }

  /**
   * The tab `id`, if `caller` may do this call to it. Every live tab counts,
   * not just the ones the bridge opened.
   */
  private mustGet(id: string | undefined, caller: Caller, kind?: BridgeKind): Controlled {
    this.syncFromPty()
    const t = id ? this.tabs.get(id) : undefined
    if (!t) throw new HttpError(404, `no tab ${id ?? ''} (closed?); see baguette_list_tabs`)
    if (kind) this.mayAct(kind, t, caller)
    return t
  }

  private describe(t: Controlled, caller: Caller): Record<string, unknown> {
    const info = this.deps.pty.list().find((s) => s.id === t.id)
    const size = this.deps.pty.sizeOf(t.id)
    return {
      id: t.id,
      provider: t.provider,
      name: t.name,
      status: info?.status ?? 'closed',
      readOnly: t.readOnly,
      exited: t.exited,
      cwd: info?.cwd,
      // 'user' = opened by hand, 'local' = by an AI on this PC, else a paired PC's id.
      owner: t.owner,
      /** Opened by whoever is asking. */
      mine: t.owner === caller.owner,
      model: info?.model,
      accountId: info?.accountId ?? (info && isAccountProvider(info.provider) ? 'default' : undefined),
      groupId: this.tabGroups.has(t.id) ? this.tabGroups.get(t.id) : undefined,
      cols: size?.cols,
      rows: size?.rows
    }
  }

  private async type(t: Controlled, text: string, submit: boolean): Promise<void> {
    if (t.exited) throw new HttpError(409, `tab ${t.id} has exited`)
    const { paste, submit: enter } = pasteSequence(text)
    // This turn's output (for `log`) starts here.
    t.lastTurnOffset = t.logOffset
    this.deps.pty.write(t.id, paste)
    t.lastInputAt = Date.now()
    if (submit) {
      await sleep(250)
      this.deps.pty.write(t.id, enter)
      // After the Enter: the paste's own echo must not count as the answer (wait-any).
      t.lastInputAt = Date.now()
    }
  }

  /**
   * Wait until the tab has produced output and then gone quiet.
   *
   * Every CLI here animates a spinner or streams text while it works and stops
   * drawing when it is done (or stopped at a permission prompt), so silence is
   * the signal — the same idea as activity.ts, with a longer quiet window
   * because a slow model can pause mid-answer. `startMs` bounds how long to
   * wait for anything to happen at all; `anyOutput` lets the open() handshake
   * count the banner already in flight.
   */
  private async waitQuiet(
    t: Controlled,
    opts: Record<string, unknown>,
    anyOutput = false
  ): Promise<{ settled: boolean; waitedMs: number }> {
    const quietMs = clampInt(opts.quietMs, 300, 60_000, 4000)
    const timeoutMs = clampInt(opts.timeoutMs, 1000, 3_600_000, 600_000)
    const startMs = clampInt(opts.startMs, 500, 600_000, 30_000)
    const t0 = Date.now()
    const before = anyOutput ? -1 : t.outputSince
    for (;;) {
      await sleep(200)
      const now = Date.now()
      const started = t.outputSince > before
      if (t.exited) return { settled: true, waitedMs: now - t0 }
      if (started && now - t.lastOutput >= quietMs) return { settled: true, waitedMs: now - t0 }
      if (!started && now - t0 >= startMs) return { settled: false, waitedMs: now - t0 }
      if (now - t0 >= timeoutMs) return { settled: false, waitedMs: now - t0 }
    }
  }

  /** Resolves once every chunk written so far has been parsed into the buffer. */
  private flush(t: Controlled): Promise<void> {
    return new Promise((resolve) => t.term.write('', resolve))
  }

  /**
   * Where to start looking for this turn's echo: the top of the screen the
   * cursor is on. Not the cursor's own line — Codex keeps the cursor in an
   * input box pinned to the bottom and inserts the conversation ABOVE it, so
   * the echo lands higher than where the cursor was (verified). The echo
   * search in replyAfter skips whatever earlier text this window takes in.
   * A full-screen (alternate-buffer) TUI redraws in place instead of
   * scrolling, so there "the lines after" means nothing; -1 tells linesFrom
   * to use the whole screen.
   */
  private async cursorLine(t: Controlled): Promise<number> {
    await this.flush(t)
    const buf = t.term.buffer.active
    return buf.type === 'alternate' ? -1 : buf.baseY
  }

  private async linesFrom(t: Controlled, from: number): Promise<string[]> {
    await this.flush(t)
    const buf = t.term.buffer.active
    // Scrollback may have dropped lines since `from` was taken; clamp, and
    // fall back to the visible screen for full-screen TUIs.
    const start = from < 0 || buf.type === 'alternate' ? buf.baseY : Math.max(0, Math.min(from, buf.length - 1))
    const out: string[] = []
    for (let i = start; i < buf.length; i++) out.push(buf.getLine(i)?.translateToString(true) ?? '')
    return tidyLines(out)
  }

  /** The last `lines` lines that have anything on them (a fresh screen is mostly blank rows). */
  private async screen(t: Controlled, lines: number): Promise<string[]> {
    const all = await this.linesFrom(t, 0)
    return all.slice(-lines)
  }
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

/** A path in a request body: non-empty, at most 1000 characters, no NUL. */
function filePathFromBody(v: unknown, field: string): string {
  if (typeof v !== 'string' || !v.trim() || v.length > 1000 || v.includes('\0')) {
    throw new HttpError(400, `${field} must be a non-empty path of at most 1000 characters`)
  }
  return v
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v ? Number(v) : NaN
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : dflt
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'body too large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
      } catch {
        reject(new HttpError(400, 'body must be JSON'))
      }
    })
    req.on('error', reject)
  })
}
