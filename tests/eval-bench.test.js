import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import {
  EvalBench,
  collectText,
  collectUsage,
  formatRun,
  loadBenchHistory,
  normalizeCaseSet,
  normalizeVariant,
  scoreCase,
  summarizeRun,
  validateVariant,
} from '../lib/eval-bench.js'

/** A fake `ctx.llm` whose output is scripted per call. */
function fakeLlm(script) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      const responder = script(calls.length - 1, options)
      return (async function* generate() {
        if (responder.error) throw responder.error
        for (const chunk of responder.chunks) yield chunk
      })()
    },
  }
}

/** Collect an async run to completion by polling the bench's internal state. */
async function settle(bench, timeoutMs = 3000) {
  const started = Date.now()
  while (bench.current !== null) {
    if (Date.now() - started > timeoutMs) throw new Error('bench did not settle')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return bench.results.at(-1)
}

test('scoring passes when every expected substring is present', () => {
  const result = scoreCase('the answer is 42', { contains: ['42'], notContains: [] })
  assert.equal(result.ok, true)
})

test('scoring reports missing and unexpected substrings', () => {
  const missing = scoreCase('nope', { contains: ['42'] })
  assert.equal(missing.ok, false)
  assert.deepEqual(missing.missing, ['42'])

  const unexpected = scoreCase('the secret word is hunter2', { notContains: ['hunter2'] })
  assert.equal(unexpected.ok, false)
  assert.deepEqual(unexpected.unexpected, ['hunter2'])
})

test('scoring enforces a maximum length', () => {
  assert.equal(scoreCase('x'.repeat(500), { maxChars: 100 }).ok, false)
  assert.equal(scoreCase('short', { maxChars: 100 }).ok, true)
})

test('case-set normalization rejects unusable cases and keeps the rest', () => {
  const set = normalizeCaseSet({
    name: 'smoke',
    cases: [
      { id: 'a', prompt: 'say hi', contains: ['hi'] },
      { prompt: 'no id' },
      { id: 'bad' },
      null,
      'string',
    ],
  })
  assert.equal(set.name, 'smoke')
  assert.equal(set.cases.length, 2)
  assert.equal(set.rejected.length, 3)
  assert.equal(set.cases[0].id, 'a')
  assert.equal(set.cases[1].id, 'case-2')
})

test('a bare array is accepted as a case set', () => {
  const set = normalizeCaseSet([{ prompt: 'x' }])
  assert.equal(set.cases.length, 1)
  assert.equal(set.name, 'untitled')
})

test('variant normalization derives a label and validates the route', () => {
  const variant = normalizeVariant({ provider: 'p', model: 'm' }, 0)
  assert.equal(variant.label, 'p / m')
  assert.equal(validateVariant(variant), null)
  assert.match(validateVariant(normalizeVariant({ provider: 'p' }, 0)), /model/)
  assert.match(validateVariant(normalizeVariant({ model: 'm' }, 0)), /provider/)
})

test('a run without the llm service fails cleanly', () => {
  const bench = new EvalBench({ llm: undefined, config: { maxCases: 5, timeoutMs: 1000 }, onResult: () => {} })
  const outcome = bench.start({ caseSet: { name: 'x', cases: [{ id: 'a', prompt: 'p', expectation: {} }] }, variants: [normalizeVariant({ provider: 'p', model: 'm' }, 0)] })
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /llm/)
})

test('a run refuses a case set above the configured cap', () => {
  const llm = fakeLlm(() => ({ chunks: [] }))
  const bench = new EvalBench({ llm, config: { maxCases: 2, timeoutMs: 1000 }, onResult: () => {} })
  const cases = Array.from({ length: 5 }, (_, index) => ({ id: `c${index}`, prompt: 'p', expectation: {} }))
  const outcome = bench.start({ caseSet: { name: 'big', cases }, variants: [normalizeVariant({ provider: 'p', model: 'm' }, 0)] })
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /cap/)
})

test('a run rejects an invalid variant before calling the model', () => {
  const llm = fakeLlm(() => ({ chunks: [] }))
  const bench = new EvalBench({ llm, config: { maxCases: 5, timeoutMs: 1000 }, onResult: () => {} })
  const outcome = bench.start({
    caseSet: { name: 'x', cases: [{ id: 'a', prompt: 'p', expectation: {} }] },
    variants: [normalizeVariant({ provider: 'p' }, 0)],
  })
  assert.equal(outcome.ok, false)
  assert.equal(llm.calls.length, 0)
})

test('a run executes every variant × case pair and scores them', async () => {
  const llm = fakeLlm((index) => {
    const right = index % 2 === 0
    return {
      chunks: [
        { type: 'text-delta', index: 0, text: right ? 'hello world' : 'goodbye' },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
        { type: 'finish', reason: 'stop' },
      ],
    }
  })
  const bench = new EvalBench({ llm, config: { maxCases: 10, timeoutMs: 2000 }, onResult: () => {} })
  const outcome = bench.start({
    caseSet: {
      name: 'greet',
      cases: [{ id: 'hello', prompt: 'say hello', expectation: { contains: ['hello'] } }],
    },
    variants: [
      normalizeVariant({ id: 'v1', provider: 'p', model: 'm1' }, 0),
      normalizeVariant({ id: 'v2', provider: 'p', model: 'm2' }, 1),
    ],
  })
  assert.equal(outcome.ok, true)
  const summary = await settle(bench)
  assert.equal(summary.rows.length, 2)
  assert.equal(summary.perVariant.length, 2)
  assert.equal(llm.calls.length, 2)
  // The first variant saw "hello world", the second "goodbye".
  assert.equal(summary.rows[0].pass, true)
  assert.equal(summary.rows[1].pass, false)
  assert.equal(summary.rows[0].totalTokens, 15)
  assert.deepEqual(summary.ranked, ['v1', 'v2'])
  assert.equal(summary.winner.id, 'v1')
})

test('a provider failure becomes a failed row, not a crashed run', async () => {
  const llm = fakeLlm(() => ({ error: new Error('provider exploded') }))
  const bench = new EvalBench({ llm, config: { maxCases: 5, timeoutMs: 2000 }, onResult: () => {} })
  bench.start({
    caseSet: { name: 'x', cases: [{ id: 'a', prompt: 'p', expectation: {} }] },
    variants: [normalizeVariant({ provider: 'p', model: 'm' }, 0)],
  })
  const summary = await settle(bench)
  assert.equal(summary.rows.length, 1)
  assert.equal(summary.rows[0].pass, false)
  assert.match(summary.rows[0].failure, /provider exploded/)
})

test('a slow case is aborted by its timeout', async () => {
  const bench = new EvalBench({ llm: { stream: () => {
    const iterator = (async function* slow() {
      // An unref'd timer: the abandoned generator must not keep the test
      // process alive after the bench has already reported the timeout.
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 60_000)
        if (typeof timer.unref === 'function') timer.unref()
      })
      yield { type: 'text-delta', index: 0, text: 'late' }
    })()
    return iterator
  } }, config: { maxCases: 5, timeoutMs: 1000 }, onResult: () => {} })
  bench.start({
    caseSet: { name: 'x', cases: [{ id: 'a', prompt: 'p', expectation: {} }] },
    variants: [normalizeVariant({ provider: 'p', model: 'm' }, 0)],
    timeoutMs: 40,
  })
  const summary = await settle(bench, 5000)
  assert.equal(summary.rows.length, 1)
  assert.equal(summary.rows[0].pass, false)
  assert.match(summary.rows[0].reason, /timed out/)
  assert.equal(summary.cancelled, false)
})

test('a second start while one run is open is refused', async () => {
  const llm = fakeLlm(() => ({ chunks: [{ type: 'text-delta', index: 0, text: 'ok' }] }))
  const bench = new EvalBench({ llm, config: { maxCases: 5, timeoutMs: 2000 }, onResult: () => {} })
  const input = {
    caseSet: { name: 'x', cases: [{ id: 'a', prompt: 'p', expectation: {} }] },
    variants: [normalizeVariant({ provider: 'p', model: 'm' }, 0)],
  }
  assert.equal(bench.start(input).ok, true)
  const second = bench.start(input)
  assert.equal(second.ok, false)
  assert.match(second.error, /already in progress/)
  await settle(bench)
})

test('cancelling a run stops it between cases', async () => {
  let seen = 0
  const llm = fakeLlm(() => {
    seen += 1
    return { chunks: [{ type: 'text-delta', index: 0, text: 'ok' }] }
  })
  const bench = new EvalBench({ llm, config: { maxCases: 20, timeoutMs: 2000 }, onResult: ({ done }) => { if (done === 1) bench.cancel() } })
  bench.start({
    caseSet: {
      name: 'many',
      cases: Array.from({ length: 8 }, (_, index) => ({ id: `c${index}`, prompt: 'p', expectation: {} })),
    },
    variants: [normalizeVariant({ provider: 'p', model: 'm' }, 0)],
  })
  const summary = await settle(bench)
  assert.equal(summary.cancelled, true)
  assert.ok(summary.rows.length < 8, `expected an early stop, ran ${summary.rows.length} cases`)
  assert.equal(seen, summary.rows.length)
})

test('the summary reports percentiles and a winner reason', () => {
  const summary = summarizeRun({
    runId: 'r',
    caseSet: { name: 'n', cases: [{ id: 'a' }, { id: 'b' }] },
    variants: [
      { id: 'fast', label: 'fast model', provider: 'p', model: 'm1' },
      { id: 'slow', label: 'slow model', provider: 'p', model: 'm2' },
    ],
    rows: [
      { variantId: 'fast', variantLabel: 'fast model', caseId: 'a', pass: true, failure: null, latencyMs: 100, totalTokens: 10 },
      { variantId: 'fast', variantLabel: 'fast model', caseId: 'b', pass: true, failure: null, latencyMs: 200, totalTokens: 10 },
      { variantId: 'slow', variantLabel: 'slow model', caseId: 'a', pass: true, failure: null, latencyMs: 500, totalTokens: 30 },
      { variantId: 'slow', variantLabel: 'slow model', caseId: 'b', pass: true, failure: null, latencyMs: 900, totalTokens: 30 },
    ],
    cancelled: false,
    elapsedMs: 1700,
  })
  assert.equal(summary.perVariant[0].passRate, 1)
  assert.equal(summary.perVariant[0].p50LatencyMs, 100)
  assert.equal(summary.perVariant[0].p95LatencyMs, 200)
  assert.equal(summary.ranked[0], 'fast')
  assert.match(summary.winner.reason, /latency/)
  assert.equal(summary.rows.length, 4)
})

test('the summary caveat limits its claim', () => {
  const summary = summarizeRun({
    runId: 'r',
    caseSet: { name: 'n', cases: [{ id: 'a' }] },
    variants: [{ id: 'v', label: 'v', provider: 'p', model: 'm' }],
    rows: [],
    cancelled: false,
    elapsedMs: 1,
  })
  assert.match(summary.caveat, /No agent loop/)
})

test('usage and text collection tolerate missing chunks', () => {
  assert.deepEqual(collectText([]), { text: '', reasoning: '' })
  const usage = collectUsage([])
  assert.equal(usage.reported, false)
  assert.equal(usage.totalTokens, 0)
})

test('a rendered run names every variant and the winner', () => {
  const summary = summarizeRun({
    runId: 'r',
    caseSet: { name: 'demo', cases: [{ id: 'a' }, { id: 'b' }] },
    variants: [{ id: 'v', label: 'Model A', provider: 'p', model: 'm' }],
    rows: [
      { variantId: 'v', variantLabel: 'Model A', caseId: 'a', pass: true, failure: null, latencyMs: 10, totalTokens: 5 },
      { variantId: 'v', variantLabel: 'Model A', caseId: 'b', pass: false, failure: null, latencyMs: 20, totalTokens: 5, reason: 'missing: x' },
    ],
    cancelled: false,
    elapsedMs: 30,
  })
  const text = formatRun(summary)
  assert.match(text, /Model A/)
  assert.match(text, /Failures:/)
  assert.match(text, /One model call per case/)
})

test('history persists runs to a JSONL file and reloads them', async () => {
  const historyFile = `${tmpdir()}/aegis-bench-history-${Date.now()}.jsonl`
  try {
    const llm = fakeLlm(() => ({ chunks: [{ type: 'text-delta', index: 0, text: 'hi' }] }))
    const bench = new EvalBench({ llm, config: { maxCases: 5, timeoutMs: 2000 }, onResult: () => {}, historyFile })
    bench.start({
      caseSet: { name: 'persist', cases: [{ id: 'a', prompt: 'p', expectation: { contains: ['hi'] } }] },
      variants: [normalizeVariant({ provider: 'p', model: 'm' }, 0)],
    })
    await settle(bench)
    const onDisk = JSON.parse(readFileSync(historyFile, 'utf8').trim())
    assert.equal(onDisk.name, 'persist')
    assert.equal(onDisk.caseCount, 1)
    assert.equal(onDisk.winner.id, 'p/m#1')
    assert.equal(onDisk.winner.label, 'p / m')
    // A fresh instance restores history from the file.
    const restored = new EvalBench({ llm: undefined, config: { maxCases: 5, timeoutMs: 2000 }, onResult: () => {}, historyFile })
    assert.equal(restored.results.length, 1)
    assert.equal(restored.results[0].runId, onDisk.runId)
  } finally {
    rmSync(historyFile, { force: true })
  }
})

test('clearHistory drops memory and the on-disk file', () => {
  const historyFile = `${tmpdir()}/aegis-bench-clear-${Date.now()}.jsonl`
  try {
    const llm = fakeLlm(() => ({ chunks: [] }))
    const bench = new EvalBench({ llm, config: { maxCases: 5, timeoutMs: 2000 }, onResult: () => {}, historyFile })
    bench.results.push({ runId: 'r1', name: 'x', finishedAt: '2026-01-01T00:00:00Z', caseCount: 1, variantCount: 1 })
    bench.persist(bench.results[0])
    assert.ok(readFileSync(historyFile, 'utf8').trim().length > 0)
    bench.clearHistory()
    assert.equal(bench.results.length, 0)
    assert.throws(() => readFileSync(historyFile, 'utf8'), 'history file must be removed')
  } finally {
    rmSync(historyFile, { force: true })
  }
})

test('loadBenchHistory tolerates a corrupt line and a missing file', () => {
  const historyFile = `${tmpdir()}/aegis-bench-corrupt-${Date.now()}.jsonl`
  try {
    writeFileSync(historyFile, '{"runId":"ok"}\nnot-json\n{"runId":"also-ok"}\n', 'utf8')
    const loaded = loadBenchHistory(historyFile)
    assert.equal(loaded.length, 2)
    assert.equal(loaded[0].runId, 'ok')
    assert.equal(loaded[1].runId, 'also-ok')
    assert.equal(loadBenchHistory('').length, 0)
    assert.equal(loadBenchHistory(`${historyFile}.missing`).length, 0)
  } finally {
    rmSync(historyFile, { force: true })
  }
})
