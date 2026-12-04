/**
 * Eval bench: run a local case set against several model/route configurations
 * and record the comparison.
 *
 * Scope decision, stated plainly because it bounds what this can promise: a
 * case here is a *prompt* plus optional expected substrings. It is not a tool
 * scenario replay and it does not drive an agent loop. That keeps it honest —
 * it measures prompt quality, latency and token cost for one call per case,
 * which is what "does this model/route/prompt change help" actually needs —
 * and it keeps the plugin unable to spend an unbounded budget by accident
 * (every case has a timeout, the case count is capped, and a run can be
 * cancelled between cases).
 *
 * All inference goes through the host's own `ctx.llm.stream`, so credentials,
 * retries and provider translation stay where they already are.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { errorLine, preview } from './util.js'

/**
 * Load past bench summaries from a JSONL file (one summary per line).
 * @param {string|undefined} file - optional path; missing/unreadable returns [].
 */
export function loadBenchHistory(file) {
  if (typeof file !== 'string' || file.length === 0) return []
  try {
    const text = readFileSync(file, 'utf8')
    const out = []
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length === 0) continue
      try {
        out.push(JSON.parse(line))
      } catch {
        // one corrupt line must not discard the whole history
      }
    }
    return out
  } catch {
    return []
  }
}

/** Sentinel returned by {@link withTimeout} when the deadline wins. */
const TIMED_OUT = Symbol('timed-out')

/**
 * Await one promise with a deadline.
 *
 * The abandoned promise keeps a no-op rejection handler so a provider that
 * rejects after the deadline cannot surface as an unhandled rejection and take
 * the host process down.
 */
function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms))
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer)
    Promise.resolve(promise).catch(() => {})
  })
}

/** Default judge: does the output contain every expected substring? */
export function scoreCase(output, expectation) {
  const text = String(output ?? '')
  const must = Array.isArray(expectation?.contains) ? expectation.contains : []
  const mustNot = Array.isArray(expectation?.notContains) ? expectation.notContains : []
  const missing = must.filter(needle => needle.length > 0 && !text.includes(needle))
  const present = mustNot.filter(needle => needle.length > 0 && text.includes(needle))
  const maxChars = Number(expectation?.maxChars)
  const tooLong = Number.isFinite(maxChars) && maxChars > 0 && text.length > maxChars
  const ok = missing.length === 0 && present.length === 0 && !tooLong
  return {
    ok,
    missing,
    unexpected: present,
    tooLong,
    reason: ok
      ? 'matched every expectation'
      : [
        missing.length > 0 ? `missing: ${missing.join(', ')}` : '',
        present.length > 0 ? `should not contain: ${present.join(', ')}` : '',
        tooLong ? `longer than ${maxChars} characters` : '',
      ].filter(Boolean).join('; '),
  }
}

/** Normalize one case from user JSON into the internal shape. */
export function normalizeCase(raw, index) {
  if (raw === null || typeof raw !== 'object') return null
  const prompt = typeof raw.prompt === 'string' ? raw.prompt : typeof raw.input === 'string' ? raw.input : ''
  if (prompt.length === 0) return null
  return {
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `case-${index + 1}`,
    prompt,
    system: typeof raw.system === 'string' ? raw.system : undefined,
    expectation: {
      contains: Array.isArray(raw.contains) ? raw.contains.map(String) : Array.isArray(raw.expect?.contains) ? raw.expect.contains.map(String) : [],
      notContains: Array.isArray(raw.notContains) ? raw.notContains.map(String) : [],
      maxChars: Number.isFinite(Number(raw.maxChars)) ? Number(raw.maxChars) : 0,
    },
  }
}

/** Normalize a whole case set document. */
export function normalizeCaseSet(raw) {
  const source = raw === null || typeof raw !== 'object' ? {} : raw
  const cases = []
  const rejected = []
  const list = Array.isArray(source) ? source : Array.isArray(source.cases) ? source.cases : []
  list.forEach((item, index) => {
    const normalized = normalizeCase(item, index)
    if (normalized === null) rejected.push({ index, reason: 'missing a non-empty `prompt` string' })
    else cases.push(normalized)
  })
  return {
    name: typeof source.name === 'string' ? source.name : 'untitled',
    cases,
    rejected,
  }
}

/** Normalize one route/variant under test. */
export function normalizeVariant(raw, index) {
  const source = raw === null || typeof raw !== 'object' ? {} : raw
  const provider = typeof source.provider === 'string' ? source.provider : ''
  const model = typeof source.model === 'string' ? source.model : ''
  return {
    id: typeof source.id === 'string' && source.id.length > 0 ? source.id : `${provider || 'route'}/${model || 'model'}#${index + 1}`,
    label: typeof source.label === 'string' && source.label.length > 0 ? source.label : `${provider || '?'} / ${model || '?'}`,
    provider,
    model,
    reasoningEffort: typeof source.reasoningEffort === 'string' ? source.reasoningEffort : undefined,
    system: typeof source.system === 'string' ? source.system : undefined,
    maxTokens: Number.isFinite(Number(source.maxTokens)) && Number(source.maxTokens) > 0 ? Number(source.maxTokens) : undefined,
  }
}

/** Validate a variant before a run; an incomplete route would fail every case. */
export function validateVariant(variant) {
  if (!variant.provider) return 'missing `provider`'
  if (!variant.model) return 'missing `model`'
  return null
}

/** Extract text from a collected stream chunk list. */
export function collectText(chunks) {
  let text = ''
  const thinking = []
  for (const chunk of chunks) {
    if (chunk?.type === 'text-delta') text += chunk.text
    else if (chunk?.type === 'reasoning-delta') thinking.push(chunk.text)
  }
  return { text, reasoning: thinking.join('') }
}

/** Sum usage across a run's chunks. */
export function collectUsage(chunks) {
  let usage = null
  let finishReason = null
  for (const chunk of chunks) {
    if (chunk?.type === 'usage') usage = chunk.usage
    else if (chunk?.type === 'finish') finishReason = chunk.reason ?? null
  }
  if (usage === null) return { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, reported: false, finishReason }
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    totalTokens: usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    reported: true,
    finishReason,
  }
}

/**
 * The bench runner. One instance per plugin; it keeps the last N results in
 * memory and (when a store is supplied) on disk as JSONL.
 */
export class EvalBench {
  /**
   * @param {object} deps - `{ llm, config, onResult, historyFile }`.
   */
  constructor({ llm, config, onResult, historyFile }) {
    this.llm = llm
    this.config = config
    this.onResult = onResult
    this.historyFile = historyFile
    /** Results, newest last. Bounded so a long-running process cannot grow forever. */
    this.results = loadBenchHistory(historyFile)
    this.running = null
    this.cancelled = false
  }

  get maxResults() {
    return 30
  }

  /** Start a run. Returns immediately with a run id; progress is reported through `onResult`. */
  start({ caseSet, variants, timeoutMs }) {
    if (this.running !== null) {
      return { ok: false, error: 'a run is already in progress; wait for it or cancel it first' }
    }
    if (this.llm === undefined || this.llm === null) {
      return { ok: false, error: 'the `llm` service is unavailable in this composition, so no model can be called' }
    }
    const limit = this.config.maxCases
    if (caseSet.cases.length === 0) return { ok: false, error: 'the case set has no usable cases' }
    if (caseSet.cases.length > limit) {
      return { ok: false, error: `the case set has ${caseSet.cases.length} cases; the configured cap is ${limit}. Split it or raise evalBench.maxCases.` }
    }
    for (const variant of variants) {
      const problem = validateVariant(variant)
      if (problem !== null) return { ok: false, error: `variant "${variant.id}" is invalid: ${problem}` }
    }
    const runId = `run-${Date.now().toString(36)}`
    const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.min(Number(timeoutMs), this.config.timeoutMs)
      : this.config.timeoutMs
    this.cancelled = false
    this.running = { id: runId, startedAt: Date.now(), caseSet: caseSet.name, variantCount: variants.length, caseCount: caseSet.cases.length }
    void this.execute({ runId, caseSet, variants, timeoutMs: effectiveTimeout })
    return { ok: true, runId, cases: caseSet.cases.length, variants: variants.length, timeoutMs: effectiveTimeout }
  }

  /** Cancel the open run between cases (a case already dispatched is left to its signal). */
  cancel() {
    if (this.running === null) return { ok: false, error: 'no run in progress' }
    this.cancelled = true
    return { ok: true, runId: this.running.id }
  }

  /** Execute one run to completion. Never throws: failures become result rows. */
  async execute({ runId, caseSet, variants, timeoutMs }) {
    const rows = []
    for (const variant of variants) {
      for (const testCase of caseSet.cases) {
        if (this.cancelled) break
        const row = await this.runOne({ runId, variant, testCase, timeoutMs })
        rows.push(row)
        try {
          this.onResult?.({ runId, row, done: rows.length, total: variants.length * caseSet.cases.length })
        } catch {
          // A status listener must never abort the bench.
        }
      }
      if (this.cancelled) break
    }
    const summary = summarizeRun({ runId, caseSet, variants, rows, cancelled: this.cancelled, elapsedMs: Date.now() - this.running.startedAt })
    this.running = null
    this.results.push(summary)
    if (this.results.length > this.maxResults) this.results.splice(0, this.results.length - this.maxResults)
    this.persist(summary)
    try {
      this.onResult?.({ runId, summary, done: rows.length, total: rows.length })
    } catch {
      // ignore
    }
    return summary
  }

  /** Append one summary to the JSONL history. Never throws. */
  persist(summary) {
    if (typeof this.historyFile !== 'string' || this.historyFile.length === 0) return
    try {
      mkdirSync(dirname(this.historyFile), { recursive: true })
      writeFileSync(this.historyFile, `${JSON.stringify(summary)}\n`, { flag: 'a' })
    } catch {
      // persistence is best-effort; a read-only home must not break the bench
    }
  }

  /** Run one case under one variant. */
  async runOne({ variant, testCase, timeoutMs }) {
    const controller = new AbortController()
    const deadline = Date.now() + timeoutMs
    const startedAt = Date.now()
    const messages = []
    const system = variant.system ?? testCase.system
    if (system !== undefined) messages.push({ role: 'system', content: [{ type: 'text', text: system }] })
    messages.push({ role: 'user', content: [{ type: 'text', text: testCase.prompt }] })

    const chunks = []
    let failure = null
    // Manual pump rather than `for await`: a provider that ignores the abort
    // signal must not hang the run. On the deadline we stop pulling and report
    // the timeout; the abandoned iterator settles on its own when the provider
    // honours the signal.
    try {
      const stream = this.llm.stream({
        provider: variant.provider,
        model: variant.model,
        ...variant.reasoningEffort === undefined ? {} : { reasoningEffort: variant.reasoningEffort },
        ...variant.maxTokens === undefined ? {} : { maxTokens: variant.maxTokens },
        messages,
        signal: controller.signal,
      })
      const iterator = stream[Symbol.asyncIterator]()
      for (;;) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          failure = `case timed out after ${timeoutMs} ms`
          controller.abort(new Error(failure))
          break
        }
        const next = await withTimeout(iterator.next(), remaining)
        if (next === TIMED_OUT) {
          failure = `case timed out after ${timeoutMs} ms`
          controller.abort(new Error(failure))
          break
        }
        if (next.done === true) break
        chunks.push(next.value)
      }
    } catch (error) {
      failure = errorLine(error)
    }
    if (controller.signal.aborted && failure === null) failure = 'the provider aborted the case'

    const { text, reasoning } = collectText(chunks)
    const usage = collectUsage(chunks)
    const elapsedMs = Date.now() - startedAt
    const score = failure === null ? scoreCase(text, testCase.expectation) : { ok: false, missing: [], unexpected: [], tooLong: false, reason: failure }
    return {
      variantId: variant.id,
      variantLabel: variant.label,
      caseId: testCase.id,
      ok: failure === null && score.ok,
      failure,
      pass: score.ok,
      reason: score.reason,
      latencyMs: elapsedMs,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      cacheReadTokens: usage.cacheReadTokens,
      usageReported: usage.reported,
      finishReason: usage.finishReason,
      outputChars: text.length,
      outputPreview: preview(text, 400),
      reasoningChars: reasoning.length,
    }
  }

  /** The most recent runs, newest first. */
  recent(limit = 10) {
    return this.results.slice(-limit).reverse()
  }

  /** Drop all in-memory results and the on-disk history file. Never throws. */
  clearHistory() {
    this.results = []
    if (typeof this.historyFile === 'string' && this.historyFile.length > 0) {
      try {
        rmSync(this.historyFile, { force: true })
      } catch {
        // best-effort; an unreadable file must not fail the cleanup command
      }
    }
  }

  /** The run currently executing, if any. */
  get current() {
    return this.running
  }
}

/** Aggregate rows into per-variant and overall figures. */
export function summarizeRun({ runId, caseSet, variants, rows, cancelled, elapsedMs }) {
  const perVariant = variants.map(variant => {
    const own = rows.filter(row => row.variantId === variant.id)
    const passed = own.filter(row => row.pass).length
    const failed = own.filter(row => row.failure !== null).length
    const latencies = own.map(row => row.latencyMs).sort((left, right) => left - right)
    const totalTokens = own.reduce((sum, row) => sum + row.totalTokens, 0)
    return {
      id: variant.id,
      label: variant.label,
      provider: variant.provider,
      model: variant.model,
      cases: own.length,
      passed,
      passRate: own.length > 0 ? passed / own.length : 0,
      failures: failed,
      p50LatencyMs: percentile(latencies, 0.5),
      p95LatencyMs: percentile(latencies, 0.95),
      totalTokens,
      meanTokens: own.length > 0 ? Math.round(totalTokens / own.length) : 0,
    }
  })
  const ranked = [...perVariant].sort((left, right) => {
    if (right.passRate !== left.passRate) return right.passRate - left.passRate
    if (left.p50LatencyMs !== right.p50LatencyMs) return left.p50LatencyMs - right.p50LatencyMs
    return left.meanTokens - right.meanTokens
  })
  const winner = ranked.length > 0 ? ranked[0] : null
  return {
    runId,
    name: caseSet.name,
    finishedAt: new Date().toISOString(),
    cancelled: cancelled === true,
    elapsedMs,
    caseCount: caseSet.cases.length,
    variantCount: variants.length,
    rows,
    perVariant,
    ranked: ranked.map(entry => entry.id),
    winner: winner === null ? null : { id: winner.id, label: winner.label, reason: winnerReason(ranked) },
    caveat: 'One model call per case. No agent loop, no tool use: this measures prompt/route quality and cost, not end-to-end task success.',
  }
}

/** Human sentence for why the first-ranked variant won. */
function winnerReason(ranked) {
  if (ranked.length < 2) return 'only one variant was tested'
  const first = ranked[0]
  const second = ranked[1]
  if (first.passRate > second.passRate) return `highest pass rate (${Math.round(first.passRate * 100)}% vs ${Math.round(second.passRate * 100)}%)`
  if (first.p50LatencyMs < second.p50LatencyMs) return `same pass rate, lower median latency (${first.p50LatencyMs} ms vs ${second.p50LatencyMs} ms)`
  return `same pass rate and latency, fewer mean tokens (${first.meanTokens} vs ${second.meanTokens})`
}

/** Nearest-rank percentile of a sorted ascending array. */
function percentile(sorted, share) {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(share * sorted.length) - 1))
  return sorted[index]
}

/** Render one run summary as text for a tool result. */
export function formatRun(summary) {
  const lines = []
  lines.push(`Bench "${summary.name}" ${summary.cancelled ? '(cancelled) ' : ''}— ${summary.caseCount} cases × ${summary.variantCount} variants in ${Math.round(summary.elapsedMs / 1000)}s`)
  lines.push('')
  lines.push('  variant                              pass    p50     p95     mean tokens')
  for (const entry of summary.perVariant) {
    lines.push(`  ${entry.label.padEnd(34).slice(0, 34)} ${String(Math.round(entry.passRate * 100) + '%').padStart(5)} ${String(entry.p50LatencyMs + 'ms').padStart(7)} ${String(entry.p95LatencyMs + 'ms').padStart(7)} ${String(entry.meanTokens).padStart(8)}`)
  }
  if (summary.winner !== null) {
    lines.push('')
    lines.push(`Best: ${summary.winner.label} — ${summary.winner.reason}`)
  }
  const failures = summary.rows.filter(row => !row.pass).slice(0, 6)
  if (failures.length > 0) {
    lines.push('')
    lines.push('Failures:')
    for (const row of failures) {
      lines.push(`  ${row.variantLabel} / ${row.caseId}: ${preview(row.reason, 140)}`)
    }
  }
  lines.push('')
  lines.push(summary.caveat)
  return lines.join('\n')
}
