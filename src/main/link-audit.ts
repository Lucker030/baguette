import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

// Append-only audit log of everything baguette-link devices do
// (docs/link-protocol.md §8). One JSON object per line; rotated to `.1` at
// MAX_BYTES so it can't grow without bound. Never given a token.

const MAX_BYTES = 5 * 1024 * 1024

export class LinkAudit {
  private checked = 0

  constructor(private readonly file: string) {}

  write(entry: Record<string, unknown>): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n'
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      // stat() at most every 100 writes; the log is small and slow-growing.
      if (++this.checked % 100 === 1) {
        try {
          if (statSync(this.file).size > MAX_BYTES) renameSync(this.file, `${this.file}.1`)
        } catch {
          /* no file yet */
        }
      }
      appendFileSync(this.file, line, 'utf8')
    } catch {
      /* the audit log must never take the server down */
    }
  }
}
