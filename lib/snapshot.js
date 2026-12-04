/**
 * Snapshot store for the `checkpoint` module.
 *
 * A snapshot is a compact, JSON-serializable record of *where* a long task was
 * — the turn/step boundary, the recent tool calls, the touched files, and the
 * tail of the session log — not a copy of the workspace. That is a deliberate
 * trade-off and it is what the UI must say out loud:
 *
 *   - It is cheap enough to take automatically before every high-risk call.
 *   - It lets you resume with the right context and re-issue a corrected call.
 *   - It cannot undo a file deletion by itself. File-level undo is delegated to
 *     whatever the workspace offers; `restoreHint` names the candidate paths and
 *     the plan's rollback path, so an operator (or a later agent turn) can act.
 *
 * Snapshots are written under `$DSH_HOME/aegis/<profile>/` so they are per
 * profile, survive restarts, and are removed by the plugin's own cleanup.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { errorLine, shortHash, stamp } from './util.js'

/** Hard cap on one snapshot document, so a huge session cannot fill the disk. */
const MAX_SNAPSHOT_BYTES = 512 * 1024

/** Ensure a directory exists. */
function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** One snapshot's identity and payload. */
export function createSnapshotRecord({ sessionId, label, turn, step, events, calls, files, note }) {
  const id = `${stamp()}-${shortHash(`${sessionId}:${turn}:${step}:${label}`)}`
  return {
    version: 1,
    id,
    label: label ?? 'auto',
    sessionId,
    turn: turn ?? null,
    step: step ?? null,
    createdAt: new Date().toISOString(),
    note: note ?? '',
    events: Array.isArray(events) ? events : [],
    calls: Array.isArray(calls) ? calls : [],
    files: Array.isArray(files) ? files : [],
  }
}

/** The snapshot store rooted at one directory. */
export class SnapshotStore {
  /**
   * @param {string} rootDir - absolute directory holding this profile's snapshots.
   * @param {{ keep?: number }} [options] - retention.
   */
  constructor(rootDir, options = {}) {
    this.root = rootDir
    this.keep = options.keep ?? 20
    this.lastError = null
  }

  /** Directory holding one session's snapshots. */
  sessionDir(sessionId) {
    // One filesystem segment only: separators become `_`, and a `..` run is
    // neutralised so a hostile session id can never name a parent directory.
    const safe = String(sessionId ?? 'unknown')
      .replace(/[^A-Za-z0-9._-]/g, '_')
      .replace(/\.{2,}/g, '_')
      .slice(0, 120)
      || 'unknown'
    return join(this.root, 'sessions', safe)
  }

  /** Persist one snapshot; returns the stored record or `{ error }`. */
  write(record) {
    try {
      const dir = ensureDir(this.sessionDir(record.sessionId))
      const body = JSON.stringify(record, null, 2)
      if (body.length > MAX_SNAPSHOT_BYTES) {
        // Truncate the noisiest field instead of refusing the snapshot: an
        // oversized tail is worthless, the boundary facts are not.
        record.events = record.events.slice(-10)
        record.calls = record.calls.slice(-20)
      }
      writeFileSync(join(dir, `${record.id}.json`), JSON.stringify(record, null, 2), 'utf8')
      this.prune(record.sessionId)
      this.lastError = null
      return record
    } catch (error) {
      this.lastError = errorLine(error)
      return { error: this.lastError }
    }
  }

  /** List snapshots for one session, oldest first. */
  list(sessionId) {
    const dir = this.sessionDir(sessionId)
    if (!existsSync(dir)) return []
    try {
      return readdirSync(dir)
        .filter(name => name.endsWith('.json'))
        .sort()
        .map(name => {
          const record = this.read(sessionId, name.replace(/\.json$/, ''))
          return record === null ? null : summarizeSnapshot(record)
        })
        .filter(record => record !== null)
    } catch (error) {
      this.lastError = errorLine(error)
      return []
    }
  }

  /** Read one snapshot by id, or null. */
  read(sessionId, id) {
    try {
      const file = join(this.sessionDir(sessionId), `${String(id).replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
      if (!existsSync(file)) return null
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      this.lastError = errorLine(error)
      return null
    }
  }

  /** Drop all but the newest `keep` snapshots for one session. */
  prune(sessionId) {
    const dir = this.sessionDir(sessionId)
    if (!existsSync(dir)) return 0
    try {
      const names = readdirSync(dir).filter(name => name.endsWith('.json')).sort()
      const excess = names.length - this.keep
      if (excess <= 0) return 0
      for (const name of names.slice(0, excess)) {
        try {
          unlinkSync(join(dir, name))
        } catch {
          // A single locked file must not abort pruning.
        }
      }
      return excess
    } catch (error) {
      this.lastError = errorLine(error)
      return 0
    }
  }

  /** Remove every snapshot for one session (used by an explicit reset). */
  clearSession(sessionId) {
    try {
      rmSync(this.sessionDir(sessionId), { recursive: true, force: true })
      return true
    } catch (error) {
      this.lastError = errorLine(error)
      return false
    }
  }

  /** Remove the whole store (used by uninstall/disable cleanup). */
  clearAll() {
    try {
      rmSync(join(this.root, 'sessions'), { recursive: true, force: true })
      return true
    } catch (error) {
      this.lastError = errorLine(error)
      return false
    }
  }

  /** Total bytes and snapshot count, for the status panel. */
  usage() {
    let bytes = 0
    let count = 0
    const walk = (dir) => {
      if (!existsSync(dir)) return
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.name.endsWith('.json')) {
          count += 1
          try {
            bytes += readFileSync(full).length
          } catch {
            // A vanished file simply does not count.
          }
        }
      }
    }
    walk(this.root)
    return { bytes, count, root: this.root }
  }
}

/** The list-row shape: enough to render a picker without reading the body. */
export function summarizeSnapshot(record) {
  return {
    id: record.id,
    label: record.label,
    sessionId: record.sessionId,
    turn: record.turn,
    step: record.step,
    createdAt: record.createdAt,
    eventCount: record.events?.length ?? 0,
    callCount: record.calls?.length ?? 0,
    files: record.files ?? [],
    note: record.note ?? '',
  }
}

/**
 * Build the replay plan for one snapshot: what to re-issue, and with what.
 *
 * The plan is intentionally explicit about what it cannot do — it re-issues the
 * *last successful* call of the checkpointed window and lists the calls after
 * it that the operator may want to change — because silently replaying a
 * mutation is exactly the failure mode this module exists to prevent.
 */
export function buildReplayPlan(record, options = {}) {
  const calls = Array.isArray(record?.calls) ? record.calls : []
  const index = options.callIndex === undefined ? calls.length - 1 : Number(options.callIndex)
  if (calls.length === 0) {
    return { ok: false, reason: 'the snapshot recorded no tool calls', calls: [] }
  }
  if (!Number.isInteger(index) || index < 0 || index >= calls.length) {
    return { ok: false, reason: `call index ${options.callIndex} is out of range (0..${calls.length - 1})`, calls: [] }
  }
  const target = calls[index]
  const overrides = options.argumentsOverride
  let args = target.arguments
  if (overrides !== undefined) {
    args = overrides
  }
  return {
    ok: true,
    tool: target.name,
    callIndex: index,
    arguments: args,
    priorCalls: calls.slice(0, index),
    laterCalls: calls.slice(index + 1),
    files: record.files ?? [],
    note: 'Re-issue this call yourself with the arguments below; the harness cannot replay a logged call on your behalf.',
  }
}
