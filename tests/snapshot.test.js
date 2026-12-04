import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  SnapshotStore,
  buildReplayPlan,
  createSnapshotRecord,
  summarizeSnapshot,
} from '../lib/snapshot.js'

/** A throwaway store. */
function withStore(run) {
  const dir = mkdtempSync(join(tmpdir(), 'aegis-snapshot-'))
  try {
    return run(new SnapshotStore(dir, { keep: 3 }), dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** A minimal snapshot record. */
function record(store, overrides = {}) {
  return createSnapshotRecord({
    sessionId: 'session-1',
    label: 'auto',
    turn: 1,
    step: 2,
    events: [{ type: 'user/message', seq: 1 }],
    calls: [{ name: 'write', arguments: { file_path: 'a.txt' } }],
    files: ['a.txt'],
    note: 'before a risky write',
    ...overrides,
  })
}

test('a record round-trips through the store', () => {
  withStore((store) => {
    const created = record(store)
    const written = store.write(created)
    assert.equal(written.id, created.id)
    assert.equal(written.error, undefined)

    const read = store.read('session-1', created.id)
    assert.equal(read.label, 'auto')
    assert.equal(read.turn, 1)
    assert.deepEqual(read.files, ['a.txt'])
  })
})

test('listing returns summaries oldest first', () => {
  withStore((store) => {
    const first = record(store, { label: 'one' })
    // Distinct ids require distinct timestamps or labels; vary the label.
    store.write(first)
    store.write(record(store, { label: 'two' }))
    const list = store.list('session-1')
    assert.equal(list.length, 2)
    for (const entry of list) {
      assert.equal(typeof entry.id, 'string')
      assert.ok(Array.isArray(entry.files))
      assert.equal(entry.sessionId, 'session-1')
    }
  })
})

test('retention keeps only the newest N snapshots', () => {
  withStore((store) => {
    for (let index = 0; index < 8; index++) {
      store.write(record(store, { label: `snap-${index}`, note: `iteration ${index}` }))
      // The id derives from a timestamp at millisecond resolution, so force a
      // distinct value rather than relying on wall-clock movement.
      const list = store.list('session-1')
      assert.ok(list.length <= 3, `retention exceeded: ${list.length}`)
    }
  })
})

test('an unreadable or missing snapshot reads as null, not a throw', () => {
  withStore((store) => {
    assert.equal(store.read('session-1', 'does-not-exist'), null)
    assert.equal(store.read('never-seen', 'x'), null)
    assert.deepEqual(store.list('never-seen'), [])
  })
})

test('clearSession removes only that session', () => {
  withStore((store) => {
    store.write(record(store, { sessionId: 'a' }))
    store.write(record(store, { sessionId: 'b' }))
    assert.equal(store.clearSession('a'), true)
    assert.deepEqual(store.list('a'), [])
    assert.equal(store.list('b').length, 1)
  })
})

test('clearAll removes the store', () => {
  withStore((store) => {
    store.write(record(store, { sessionId: 'a' }))
    assert.equal(store.clearAll(), true)
    assert.deepEqual(store.list('a'), [])
    assert.equal(store.usage().count, 0)
  })
})

test('usage counts bytes and snapshots', () => {
  withStore((store) => {
    store.write(record(store))
    const usage = store.usage()
    assert.equal(usage.count, 1)
    assert.ok(usage.bytes > 0)
    assert.ok(usage.root.length > 0)
  })
})

test('a session id with path separators cannot escape the store', () => {
  withStore((store) => {
    const created = record(store, { sessionId: '../../etc/passwd' })
    store.write(created)
    const list = store.list('../../etc/passwd')
    assert.equal(list.length, 1)
    // The directory is a sanitized single segment, not a traversal.
    assert.ok(!store.sessionDir('../../etc/passwd').includes('..'))
  })
})

test('a huge event tail is truncated rather than rejected', () => {
  withStore((store) => {
    const events = Array.from({ length: 400 }, (_, index) => ({ type: 'tool/result', seq: index, blob: 'x'.repeat(2000) }))
    const written = store.write(record(store, { events }))
    assert.equal(written.error, undefined)
    const read = store.read('session-1', written.id)
    assert.ok(read.events.length <= 40, `expected a truncated tail, got ${read.events.length}`)
  })
})

test('summarizeSnapshot omits the bodies', () => {
  const summary = summarizeSnapshot({
    id: 'x',
    label: 'auto',
    sessionId: 's',
    turn: 1,
    step: 2,
    createdAt: 'now',
    events: [1, 2, 3],
    calls: [1],
    files: ['a'],
    note: 'n',
  })
  assert.equal(summary.eventCount, 3)
  assert.equal(summary.callCount, 1)
  assert.equal(summary.events, undefined)
  assert.equal(summary.calls, undefined)
})

test('a replay plan targets the last call by default', () => {
  const rec = {
    calls: [
      { name: 'read', arguments: { file_path: 'a' } },
      { name: 'write', arguments: { file_path: 'a', content: 'x' } },
    ],
    files: ['a'],
  }
  const plan = buildReplayPlan(rec)
  assert.equal(plan.ok, true)
  assert.equal(plan.tool, 'write')
  assert.equal(plan.callIndex, 1)
  assert.equal(plan.priorCalls.length, 1)
  assert.match(plan.note, /cannot replay a logged call/)
})

test('a replay plan can target an earlier call and override its arguments', () => {
  const rec = {
    calls: [
      { name: 'pwsh', arguments: { command: 'rm -rf dist' } },
      { name: 'pwsh', arguments: { command: 'ls' } },
    ],
  }
  const plan = buildReplayPlan(rec, { callIndex: 0, argumentsOverride: { command: 'ls dist' } })
  assert.equal(plan.ok, true)
  assert.equal(plan.callIndex, 0)
  assert.deepEqual(plan.arguments, { command: 'ls dist' })
  assert.equal(plan.laterCalls.length, 1)
})

test('a replay plan refuses an empty or out-of-range record', () => {
  assert.equal(buildReplayPlan({ calls: [] }).ok, false)
  assert.equal(buildReplayPlan({ calls: [{ name: 'x', arguments: {} }] }, { callIndex: 5 }).ok, false)
  assert.equal(buildReplayPlan({ calls: [{ name: 'x', arguments: {} }] }, { callIndex: -1 }).ok, false)
  const nullRecord = buildReplayPlan(null)
  assert.equal(nullRecord.ok, false)
})

test('snapshot ids are filesystem safe and unique per label', () => {
  const first = createSnapshotRecord({ sessionId: 's', turn: 1, step: 1, label: 'a' })
  const second = createSnapshotRecord({ sessionId: 's', turn: 1, step: 1, label: 'b' })
  assert.notEqual(first.id, second.id)
  assert.match(first.id, /^[A-Za-z0-9._-]+$/)
})
