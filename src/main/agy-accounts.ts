import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from './atomic-write'

// Switchable multi-account support for Antigravity (`agy`).
//
// Unlike Claude/Codex/Copilot, `agy` stores its active sign-in in one fixed
// Windows Credential Manager Generic entry (`gemini:antigravity`) rather than
// a per-process config directory. Switching accounts therefore snapshots the
// current credential blob (DPAPI-encrypted via Electron safeStorage) into the
// outgoing account's slot, then restores the incoming slot's snapshot (or
// clears the OS slot if the incoming account has not signed in yet).

export const AGY_CRED_TARGET = 'gemini:antigravity'

export interface WindowsCredBlob {
  userName: string
  blobBase64: string
  persist: number
}

export interface CredBackend {
  read(target: string): Promise<WindowsCredBlob | null>
  write(target: string, cred: WindowsCredBlob): Promise<void>
  remove(target: string): Promise<void>
}

export interface AgyAccountDeps {
  slotsRoot: string
  backend?: CredBackend
  encrypt: (plain: string) => Buffer
  decrypt: (cipher: Buffer) => string
  log?: { info(m: string): void; warn(m: string): void }
}

const PS_CRED_HELPER = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class BaguetteCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public IntPtr TargetName;
    public IntPtr Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public IntPtr TargetAlias;
    public IntPtr UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWrite(ref CREDENTIAL credential, uint flags);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredDelete(string target, uint type, uint flags);

  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr buffer);
}
"@
`

function runPsCred(script: string, env: Record<string, string>): Promise<string> {
  const full = `[Console]::OutputEncoding = [Text.Encoding]::UTF8\n${PS_CRED_HELPER}\n${script}`
  const encoded = Buffer.from(full, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        timeout: 10_000,
        encoding: 'utf8',
        env: { ...process.env, ...env }
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || stdout || err.message).trim()))
        } else {
          resolve(stdout.trim())
        }
      }
    )
  })
}

export const windowsCredBackend: CredBackend = {
  async read(target) {
    if (process.platform !== 'win32') return null
    const script = `
$target = $env:BAGUETTE_CRED_TARGET
$ptr = [IntPtr]::Zero
if (-not [BaguetteCred]::CredRead($target, 1, 0, [ref]$ptr)) {
  Write-Output 'NULL'
  exit 0
}
try {
  $c = [Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [type][BaguetteCred+CREDENTIAL])
  $bytes = New-Object byte[] $c.CredentialBlobSize
  if ($c.CredentialBlobSize -gt 0 -and $c.CredentialBlob -ne [IntPtr]::Zero) {
    [Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $bytes, 0, [int]$c.CredentialBlobSize)
  }
  $user = if ($c.UserName -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::PtrToStringUni($c.UserName) } else { '' }
  @{ userName = $user; blobBase64 = [Convert]::ToBase64String($bytes); persist = [int]$c.Persist } | ConvertTo-Json -Compress
} finally {
  [BaguetteCred]::CredFree($ptr)
}
`
    const out = await runPsCred(script, { BAGUETTE_CRED_TARGET: target })
    if (!out || out === 'NULL') return null
    const parsed = JSON.parse(out) as Partial<WindowsCredBlob>
    if (typeof parsed.blobBase64 !== 'string') return null
    return {
      userName: typeof parsed.userName === 'string' ? parsed.userName : '',
      blobBase64: parsed.blobBase64,
      persist: typeof parsed.persist === 'number' && parsed.persist >= 1 && parsed.persist <= 3 ? parsed.persist : 2
    }
  },

  async write(target, cred) {
    if (process.platform !== 'win32') return
    const script = `
$target = $env:BAGUETTE_CRED_TARGET
$user = $env:BAGUETTE_CRED_USER
$bytes = [Convert]::FromBase64String($env:BAGUETTE_CRED_BLOB)
$persist = [uint32]$env:BAGUETTE_CRED_PERSIST
$tPtr = [Runtime.InteropServices.Marshal]::StringToCoTaskMemUni($target)
$uPtr = [Runtime.InteropServices.Marshal]::StringToCoTaskMemUni($user)
$bPtr = if ($bytes.Length -gt 0) { [Runtime.InteropServices.Marshal]::AllocCoTaskMem($bytes.Length) } else { [IntPtr]::Zero }
try {
  if ($bytes.Length -gt 0) { [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $bPtr, $bytes.Length) }
  $c = New-Object BaguetteCred+CREDENTIAL
  $c.Type = 1
  $c.TargetName = $tPtr
  $c.UserName = $uPtr
  $c.CredentialBlobSize = [uint32]$bytes.Length
  $c.CredentialBlob = $bPtr
  $c.Persist = $persist
  if (-not [BaguetteCred]::CredWrite([ref]$c, 0)) {
    throw "CredWrite failed with Win32 error $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
} finally {
  [Runtime.InteropServices.Marshal]::FreeCoTaskMem($tPtr)
  [Runtime.InteropServices.Marshal]::FreeCoTaskMem($uPtr)
  if ($bPtr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeCoTaskMem($bPtr) }
}
`
    await runPsCred(script, {
      BAGUETTE_CRED_TARGET: target,
      BAGUETTE_CRED_USER: cred.userName,
      BAGUETTE_CRED_BLOB: cred.blobBase64,
      BAGUETTE_CRED_PERSIST: String(cred.persist || 2)
    })
  },

  async remove(target) {
    if (process.platform !== 'win32') return
    const script = `
$target = $env:BAGUETTE_CRED_TARGET
[void][BaguetteCred]::CredDelete($target, 1, 0)
`
    await runPsCred(script, { BAGUETTE_CRED_TARGET: target })
  }
}

const SLOT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i

export function normalizeSlotId(id: string | null | undefined): string {
  const s = (id ?? '').trim()
  if (!s || s === 'default') return 'default'
  if (!SLOT_RE.test(s)) throw new Error(`無效的 Antigravity 帳號槽名稱：${s}`)
  return s
}

function snapshotFile(slotsRoot: string, slot: string): string {
  return join(slotsRoot, slot, 'cred.enc')
}

let switchChain: Promise<unknown> = Promise.resolve()

/**
 * Swap the active Windows Credential Manager entry (`gemini:antigravity`) from
 * `fromId` to `toId`. Serialized so rapid clicks cannot interleave snapshots.
 */
export function switchAgyAccount(
  fromId: string | null | undefined,
  toId: string | null | undefined,
  deps: AgyAccountDeps
): Promise<{ restored: boolean }> {
  const run = async (): Promise<{ restored: boolean }> => {
    const fromSlot = normalizeSlotId(fromId)
    const toSlot = normalizeSlotId(toId)
    if (fromSlot === toSlot) return { restored: true }

    const backend = deps.backend ?? windowsCredBackend

    // 1. Backup current active credential into `fromSlot`.
    const current = await backend.read(AGY_CRED_TARGET)
    if (current) {
      const outPath = snapshotFile(deps.slotsRoot, fromSlot)
      mkdirSync(dirname(outPath), { recursive: true })
      const cipher = deps.encrypt(JSON.stringify(current))
      writeFileAtomic(outPath, cipher.toString('base64'))
      deps.log?.info(`agy-accounts: backed up active credential to slot "${fromSlot}"`)
    }

    // 2. Restore `toSlot` snapshot if present, else clear OS slot for fresh login.
    const inPath = snapshotFile(deps.slotsRoot, toSlot)
    if (existsSync(inPath)) {
      const cipher = Buffer.from(readFileSync(inPath, 'utf8').trim(), 'base64')
      const cred = JSON.parse(deps.decrypt(cipher)) as WindowsCredBlob
      await backend.write(AGY_CRED_TARGET, cred)
      deps.log?.info(`agy-accounts: restored credential from slot "${toSlot}"`)
      return { restored: true }
    }

    await backend.remove(AGY_CRED_TARGET)
    deps.log?.info(`agy-accounts: cleared active credential for fresh login in slot "${toSlot}"`)
    return { restored: false }
  }

  const next = switchChain.then(run, run)
  switchChain = next.catch(() => {})
  return next
}
