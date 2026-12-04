/**
 * Context-lens: turn the token meter's numbers into an answer to "what is
 * eating my window, and what should I do about it".
 *
 * Two hard rules learned from the host's own token meter:
 *
 *   - The breakdown is an *estimate* from a fixed heuristic (four characters per
 *     token). It is composition, not billing. Every report says so.
 *   - The measurement must prefer the host's own numbers when the
 *     `tokenMeter` service is present, and fall back to its own fold otherwise,
 *     so the plugin still works in a composition without that service.
 */
import { formatBytes, preview } from './util.js'

/** The fixed heuristic used by the host: ~4 characters per token plus block overhead. */
export const CHARS_PER_TOKEN = 4
const BLOCK_OVERHEAD = 4
const ROLE_OVERHEAD = 4

/** Price one string with the shared heuristic. */
export function estimateText(text) {
  const value = String(text ?? '')
  if (value.length === 0) return 0
  // CJK characters are closer to one token each; counting them at the ASCII
  // rate badly under-prices exactly the sessions that need the warning most.
  let wide = 0
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code > 0x2e80) wide += 1
  }
  const narrow = value.length - wide
  return Math.ceil(narrow / CHARS_PER_TOKEN) + wide
}

/** Price one content block. */
export function estimateBlock(block) {
  if (block === null || typeof block !== 'object') return 0
  if (block.type === 'text') return estimateText(block.text) + BLOCK_OVERHEAD
  if (block.type === 'tool-call') {
    return estimateText(block.name) + estimateText(block.arguments) + BLOCK_OVERHEAD
  }
  if (block.type === 'tool-result') {
    return estimateText(flattenContent(block.content)) + BLOCK_OVERHEAD
  }
  if (block.type === 'image') return 800 + BLOCK_OVERHEAD
  if (block.type === 'file') return estimateText(String(block.path ?? block.name ?? '')) + BLOCK_OVERHEAD
  return estimateText(JSON.stringify(block).slice(0, 2000)) + BLOCK_OVERHEAD
}

/** Price one message's content. */
export function estimateMessage(message) {
  if (message === null || typeof message !== 'object') return 0
  const content = Array.isArray(message.content) ? message.content : []
  let total = ROLE_OVERHEAD
  for (const block of content) total += estimateBlock(block)
  return total
}

/** Flatten a content array into text (used only for pricing). */
export function flattenContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => (typeof block === 'string' ? block : block?.text ?? block?.content ?? '')).join('')
}

/**
 * Fold a session event list into the four buckets the dashboard shows.
 *
 * The buckets match the plan's wording — system rules, tool definitions and
 * results, conversation history — plus a `tools` bucket whose price comes from
 * the latest request header when one is available.
 *
 * @param {Array<object>} events - session events with `{ type, data, seq }`.
 * @returns {object} `{ systemTokens, userTokens, assistantTokens, toolTokens, toolSchemaTokens, total, buckets, heaviest }`
 */
export function foldEvents(events) {
  let systemTokens = 0
  let userTokens = 0
  let assistantTokens = 0
  let toolTokens = 0
  let toolSchemaTokens = 0
  const byType = new Map()
  const heaviest = []

  for (const event of events ?? []) {
    if (event === null || typeof event !== 'object') continue
    const type = String(event.type ?? '')
    const data = event.data ?? {}
    let tokens = 0

    switch (type) {
      case 'system/message':
        tokens = estimateMessage(data)
        systemTokens += tokens
        break
      case 'user/message':
        tokens = estimateMessage(data)
        userTokens += tokens
        break
      case 'assistant/message':
        tokens = estimateMessage(data)
        assistantTokens += tokens
        break
      case 'tool/result':
        tokens = estimateMessage(data.message) + estimateText(data.meta ? JSON.stringify(data.meta).slice(0, 4000) : '')
        toolTokens += tokens
        break
      case 'tool/call':
        tokens = estimateText(data.name) + estimateText(data.arguments)
        toolTokens += tokens
        break
      case 'request/header': {
        const header = data.header ?? {}
        const tools = Array.isArray(header.tools) ? header.tools : []
        toolSchemaTokens = estimateText(JSON.stringify(tools))
        continue
      }
      case 'assistant/attempt': {
        const stream = Array.isArray(data.stream) ? data.stream : []
        tokens = estimateText(JSON.stringify(stream).slice(0, 20000))
        assistantTokens += tokens
        break
      }
      default:
        continue
    }
    const previous = byType.get(type) ?? 0
    byType.set(type, previous + tokens)
    if (tokens > 0) heaviest.push({ type, seq: event.seq, tokens, preview: preview(describeEvent(type, data), 120) })
  }

  const buckets = [
    { key: 'system', label: 'System rules', tokens: systemTokens },
    { key: 'toolSchema', label: 'Tool definitions', tokens: toolSchemaTokens },
    { key: 'conversation', label: 'Conversation', tokens: userTokens + assistantTokens },
    { key: 'toolOutput', label: 'Tool calls and results', tokens: toolTokens },
  ]
  const total = buckets.reduce((sum, bucket) => sum + bucket.tokens, 0)
  for (const bucket of buckets) bucket.share = total > 0 ? bucket.tokens / total : 0
  heaviest.sort((left, right) => right.tokens - left.tokens)

  return {
    systemTokens,
    userTokens,
    assistantTokens,
    toolTokens,
    toolSchemaTokens,
    total: Math.max(0, total),
    buckets: buckets.sort((left, right) => right.tokens - left.tokens),
    byType: [...byType.entries()].sort((left, right) => right[1] - left[1]).map(([type, tokens]) => ({ type, tokens })),
    heaviest: heaviest.slice(0, 12),
    caveat: `Heuristic estimate at ~${CHARS_PER_TOKEN} ASCII characters per token (CJK counted per character). Composition, not billing.`,
  }
}

/** A one-line description of an event, for the "heaviest items" list. */
function describeEvent(type, data) {
  if (type === 'tool/result') {
    const blocks = data.message?.content ?? []
    return `${data.message?.source?.toolName ?? 'tool'} result: ${flattenContent(blocks)}`
  }
  if (type === 'tool/call') return `${data.name}(${preview(String(data.arguments ?? ''), 80)})`
  return flattenContent(data.content ?? '') || type
}

/**
 * Build the optimization advice for one report.
 *
 * Advice is ranked by estimated saving, and every item states the concrete
 * action plus who can perform it (agent or user) so it is actionable rather than
 * decorative.
 *
 * @param {object} report - output of {@link foldEvents}.
 * @param {{ contextWindow?: number, warnRatio?: number, warnTokens?: number }} [limits]
 */
export function advise(report, limits = {}) {
  const advice = []
  const total = report.total
  const window = Number(limits.contextWindow)
  const ratio = Number.isFinite(window) && window > 0 ? total / window : null
  const warnRatio = limits.warnRatio ?? 0.72
  const warnTokens = limits.warnTokens ?? 0

  if (ratio !== null && ratio >= warnRatio) {
    advice.push({
      severity: 'high',
      saving: Math.round(total - window * warnRatio),
      who: 'user',
      action: `Context is at ~${Math.round(ratio * 100)}% of the ${window.toLocaleString()}-token window. Compact the session or start a new one before the next long turn.`,
    })
  } else if (warnTokens > 0 && total >= warnTokens) {
    advice.push({
      severity: 'medium',
      saving: total - warnTokens,
      who: 'user',
      action: `Context passed the configured ${warnTokens.toLocaleString()}-token warning line.`,
    })
  }

  const toolBucket = report.buckets.find(bucket => bucket.key === 'toolOutput')
  if (toolBucket && toolBucket.share > 0.35) {
    advice.push({
      severity: 'high',
      saving: Math.round(toolBucket.tokens * 0.6),
      who: 'agent',
      action: `Tool output is ${Math.round(toolBucket.share * 100)}% of the context. Re-read files with offset/limit, prefer grep over reading whole files, and avoid re-running a command whose output is already in the transcript.`,
    })
  }
  const conversation = report.buckets.find(bucket => bucket.key === 'conversation')
  if (conversation && conversation.share > 0.5) {
    advice.push({
      severity: 'medium',
      saving: Math.round(conversation.tokens * 0.4),
      who: 'user',
      action: `Conversation history is ${Math.round(conversation.share * 100)}% of the context. The current task probably does not need the earlier turns — a fresh session with the same files is cheaper than compacting.`,
    })
  }
  if (report.toolSchemaTokens > 6000) {
    advice.push({
      severity: 'medium',
      saving: Math.round(report.toolSchemaTokens * 0.5),
      who: 'user',
      action: `${report.toolSchemaTokens.toLocaleString()} tokens are spent on tool definitions every request. Disable MCP servers and plugins you are not using for this task; their schemas are re-sent on every step.`,
    })
  }
  const biggest = report.heaviest[0]
  if (biggest && total > 0 && biggest.tokens / total > 0.2) {
    advice.push({
      severity: 'info',
      saving: 0,
      who: 'agent',
      action: `The single largest item is a ${biggest.type} at ${biggest.tokens.toLocaleString()} tokens (${Math.round((biggest.tokens / total) * 100)}%): ${preview(biggest.preview, 100)}`,
    })
  }
  return advice.sort((left, right) => right.saving - left.saving)
}

/** Render one report as a compact multi-line text block for a tool result. */
export function formatReport(report, limits = {}) {
  const lines = []
  lines.push(`Context composition (estimate): ${report.total.toLocaleString()} tokens`)
  const window = Number(limits.contextWindow)
  if (Number.isFinite(window) && window > 0) {
    lines.push(`Window: ${window.toLocaleString()} tokens (${Math.round((report.total / window) * 100)}% used)`)
  }
  lines.push('')
  for (const bucket of report.buckets) {
    const bar = renderBar(bucket.share, 24)
    lines.push(`  ${bucket.label.padEnd(24)} ${String(bucket.tokens).padStart(8)}  ${bar} ${Math.round(bucket.share * 100)}%`)
  }
  if (report.byType.length > 0) {
    lines.push('')
    lines.push('By event type:')
    for (const row of report.byType.slice(0, 8)) {
      lines.push(`  ${row.type.padEnd(24)} ${String(row.tokens).padStart(8)}`)
    }
  }
  const advice = advise(report, limits)
  if (advice.length > 0) {
    lines.push('')
    lines.push('What to do:')
    for (const item of advice.slice(0, 6)) {
      const saving = item.saving > 0 ? ` (~${item.saving.toLocaleString()} tokens saved)` : ''
      lines.push(`  [${item.who}] ${item.action}${saving}`)
    }
  }
  lines.push('')
  lines.push(report.caveat)
  return lines.join('\n')
}

/** A fixed-width share bar. */
function renderBar(share, width) {
  const filled = Math.max(0, Math.min(width, Math.round(share * width)))
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`
}

/** Human summary of one session's measured pressure, used by the panel header. */
export function pressureLine({ measured, window, source }) {
  const parts = [`${measured.toLocaleString()} tokens`]
  if (Number.isFinite(window) && window > 0) parts.push(`${Math.round((measured / window) * 100)}% of ${window.toLocaleString()}`)
  parts.push(source === 'host' ? 'measured by tokenMeter' : 'estimated by aegis')
  return parts.join(' · ')
}

/** Byte size label helper re-exported for the panel. */
export { formatBytes }
