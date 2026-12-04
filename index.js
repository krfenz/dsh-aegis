/**
 * dsh-aegis — Host half.
 *
 * Design constraints this file honours, each for a concrete reason:
 *
 *   - **No import of a DSH package.** Every host capability is reached through
 *     `ctx.get(...)` / `ctx.inject([...])` and every tool is registered as a
 *     plain object matching the registry's `ToolDefinition` contract. A linked
 *     package resolves its own `import.meta.url` to the workspace, so a static
 *     `import '@deepseek-ai/dsh-tools'` would resolve from the wrong tree and
 *     fail at load time. Doing it this way means the plugin loads in any
 *     composition, with or without the services it can use.
 *   - **Optional services stay optional.** `tools`, `commands`, `llm`,
 *     `sessionProjections`, `agents` and `profileContext` are all injected;
 *     whichever are missing simply disable the features that need them, and
 *     `aegis_status` reports what was found.
 *   - **Nothing throws into the host pipeline.** Policy listeners observe and
 *     decide with plain data; a failing listener must not break a tool call.
 *   - **Local only.** No network egress anywhere: no fetch, no socket client,
 *     no HTTP surface: the Web UI reaches the plugin through a session command.
 */
import { readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { EvalBench, formatRun, loadBenchHistory, normalizeCaseSet, normalizeVariant } from './lib/eval-bench.js'
import {
  advise,
  estimateText,
  foldEvents,
  formatReport,
  pressureLine,
} from './lib/context-lens.js'
import { classifyCall, gateDecision, riskRank } from './lib/gate.js'
import { analyzeDiff, renderDiffReport } from './lib/diff.js'
import { scanMcpJson, renderMcpReport } from './lib/mcp.js'
import { auditPackage, baselineCheck, buildProfileInventory, diffInventories } from './lib/guard.js'
import { Guardrail, resolveGuardrailConfig } from './lib/guardrail.js'
import { SnapshotStore, buildReplayPlan, createSnapshotRecord, summarizeSnapshot } from './lib/snapshot.js'
import { errorLine, instanceId, matchesAny, preview, stamp } from './lib/util.js'

/** Cordis plugin name, used by loader diagnostics. */
export const name = 'aegis'

/** Bounded in-memory record of recent policy decisions, per session. */
const MAX_DECISIONS = 200

/** A ring buffer that keeps the newest entries. */
function pushBounded(list, entry, limit = MAX_DECISIONS) {
  list.push(entry)
  if (list.length > limit) list.splice(0, list.length - limit)
}

/** Resolve the DSH home without importing the host's path helper. */
function resolveHome(ctx) {
  try {
    const profile = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
    if (profile !== undefined && typeof profile.home === 'string' && profile.home.length > 0) return profile.home
  } catch {
    // fall through
  }
  const env = process.env.DSH_HOME
  if (typeof env === 'string' && env.trim().length > 0) return env
  const home = process.env.USERPROFILE || process.env.HOME
  return home ? `${home}/.dsh` : '.dsh'
}

/** The MCP config file the plugin manager owns (the global one; never the import envelope). */
const MCP_CONFIG_NAME = 'dsh-mcp.json'

/** Resolve the profile name, so state stays per profile. */
function resolveProfileName(ctx) {
  try {
    const profile = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
    if (profile !== undefined && typeof profile.name === 'string' && profile.name.length > 0) return profile.name
  } catch {
    // fall through
  }
  const env = process.env.DSH_PROFILE
  if (typeof env === 'string' && env.trim().length > 0) return env
  return 'default'
}

/**
 * The plugin. Everything a caller can observe is reachable from the returned
 * state object, which the tools and the `/aegis` command both read.
 */
export function apply(ctx, config) {
  /** Live plugin state; `config` is re-read on every decision so a settings edit is live. */
  const state = {
    id: instanceId(),
    startedAt: Date.now(),
    config: resolveGuardrailConfig(config),
    /** Which optional host services were found; reported by `aegis_status`. */
    services: {},
    /** Recent decisions per session id. */
    decisions: new Map(),
    /** Profile inventory before/after a change, for the diff view. */
    inventories: { before: null, after: null },
    /** The bench instance, created once `llm` is available. */
    bench: null,
    /** Cached context reports per session, invalidated by a new decision. */
    reports: new Map(),
    /** Latest end-of-turn diff audit summary, when autoAudit is on. */
    autoAudit: { at: 0, source: '', stats: null, findings: [] },
  }

  const guardrail = new Guardrail(state.config, {
    onTrip: (trip) => {
      state.notice = trip
    },
  })

  const home = resolveHome(ctx)
  const profileName = resolveProfileName(ctx)
  /** `<home>/aegis/<profile>` keeps every profile isolated and is removed by cleanup. */
  const dataDir = `${home}/aegis/${profileName}`.replaceAll('\\', '/')
  const snapshots = new SnapshotStore(`${dataDir}/snapshots`, { keep: state.config.snapshot.keep })

  state.paths = { home, profileName, dataDir, snapshots: `${dataDir}/snapshots` }

  /** Record one policy decision for the tools to read back. */
  function recordDecision(sessionId, entry) {
    const key = String(sessionId ?? 'unknown')
    let list = state.decisions.get(key)
    if (list === undefined) {
      list = []
      state.decisions.set(key, list)
    }
    pushBounded(list, entry)
  }

  /** Read the recorded decisions for one session. */
  function readDecisions(sessionId) {
    return state.decisions.get(String(sessionId ?? 'unknown')) ?? []
  }

  // ---------------------------------------------------------------- sessions

  /**
   * A host-only projection holding the bounded trail this plugin needs
   * (recent events with prices, recent tool calls, turn/step). Host-only means
   * no `wire` block: the value never reaches the browser as session state.
   *
   * The fold is pure and returns the same reference for events it ignores, which
   * is what keeps an eager per-event drive cheap.
   */
  const TRAIL_EVENTS = 60
  const TRAIL_CALLS = 40
  const definition = {
    key: 'aegisTrail',
    stateVersion: 1,
    stateSchema: {
      parse(value) {
        const source = value !== null && typeof value === 'object' ? value : {}
        return {
          turn: Number.isFinite(source.turn) ? source.turn : 0,
          step: Number.isFinite(source.step) ? source.step : 0,
          events: Array.isArray(source.events) ? source.events : [],
          calls: Array.isArray(source.calls) ? source.calls : [],
          totals: source.totals !== null && typeof source.totals === 'object' ? source.totals : {},
        }
      },
    },
    init: () => ({ turn: 0, step: 0, events: [], calls: [], totals: {} }),
    apply: (current, event) => {
      const type = typeof event?.type === 'string' ? event.type : ''
      const data = event?.data ?? {}
      if (type === 'turn/start') {
        return { ...current, turn: Number(data.turn ?? current.turn), step: 0 }
      }
      if (type === 'step/start') {
        return { ...current, step: Number(data.step ?? current.step) }
      }
      if (type === 'tool/call') {
        const call = {
          callId: String(data.callId ?? ''),
          name: String(data.name ?? ''),
          turn: Number(data.turn ?? current.turn),
          step: Number(data.step ?? current.step),
          arguments: preview(String(data.arguments ?? ''), 400),
          files: extractFiles(String(data.arguments ?? '')),
          seq: event.seq,
          time: event.time,
        }
        return { ...current, calls: [...current.calls, call].slice(-TRAIL_CALLS) }
      }
      const priced = priceEvent(type, data)
      if (priced === null) return current
      const entry = { type, seq: event.seq, time: event.time, tokens: priced.tokens, preview: priced.preview }
      return {
        ...current,
        events: [...current.events, entry].slice(-TRAIL_EVENTS),
        totals: { ...current.totals, [type]: (current.totals[type] ?? 0) + priced.tokens },
      }
    },
  }

  /** Price one event for the trail; returns null for events worth ignoring. */
  function priceEvent(type, data) {
    switch (type) {
      case 'system/message':
      case 'user/message':
      case 'assistant/message':
        return { tokens: priceMessage(data), preview: preview(flatten(data), 140) }
      case 'tool/result':
        return {
          tokens: priceMessage(data.message) + estimateText(data.meta ? JSON.stringify(data.meta).slice(0, 4000) : ''),
          preview: preview(`${data.message?.source?.toolName ?? 'tool'}: ${flatten(data.message)}`, 140),
        }
      default:
        return null
    }
  }

  /** Price one message-shaped object with the shared heuristic. */
  function priceMessage(message) {
    const content = Array.isArray(message?.content) ? message.content : []
    let total = 4
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      if (typeof block.text === 'string') total += estimateText(block.text) + 4
      else if (block.type === 'tool-call') total += estimateText(block.name) + estimateText(block.arguments) + 4
      else total += estimateText(JSON.stringify(block).slice(0, 4000)) + 4
    }
    return total
  }

  /** Flatten message content into text for previews. */
  function flatten(message) {
    const content = Array.isArray(message?.content) ? message.content : []
    return content.map(block => (typeof block?.text === 'string' ? block.text : '')).join(' ')
  }

  /** Extract plausible file paths from a raw argument string. */
  function extractFiles(rawArguments) {
    const out = []
    const re = /"(?:file_path|path|workdir|cwd)"\s*:\s*"([^"]{1,400})"/g
    let match
    while ((match = re.exec(rawArguments)) !== null) {
      out.push(match[1])
      if (out.length >= 8) break
    }
    return out
  }

  // Where the trail handle lives once the projection service is available.
  let trailHandle = null

  // ------------------------------------------------------------ tools surface

  /** Read the trail for one session, or null when the projection is unavailable. */
  function trailOf(session) {
    if (trailHandle === null || session === undefined || session === null) return null
    try {
      return trailHandle.stateOf(session)
    } catch {
      return null
    }
  }

  /** Write one snapshot for a session; shared by the tool and the `/aegis checkpoint` command. */
  function captureSessionSnapshot(store, currentState, session, { label = 'manual', note = '' } = {}) {
    const sessionId = String(session?.id ?? '')
    if (sessionId.length === 0) return { ok: false, text: 'snapshot failed: no owning agent session' }
    const trail = trailOf(session)
    const record = createSnapshotRecord({
      sessionId,
      label,
      turn: trail?.turn,
      step: trail?.step,
      events: trail?.events?.slice(-currentState.config.snapshot.tailEvents) ?? [],
      calls: trail?.calls ?? [],
      files: [...new Set((trail?.calls ?? []).flatMap(call => call.files ?? []))],
      note,
    })
    const written = store.write(record)
    if (written.error !== undefined) return { ok: false, text: `snapshot failed: ${written.error}` }
    return {
      ok: true,
      text: `Snapshot created: ${written.id}\n  turn ${written.turn}, step ${written.step}, ${written.calls.length} calls, ${written.files.length} files`,
    }
  }

  /** Build the context report for one session: host numbers first, own fold as fallback. */
  function reportFor(session) {
    if (session === undefined || session === null) return null
    const trail = trailOf(session)
    const events = trail?.events ?? []
    const own = foldEvents(events.map(entry => ({ type: entry.type, seq: entry.seq, data: {} })))
    // Prefer the host's own breakdown when it is registered: it is the number
    // the compaction policy itself acts on, so the command cannot disagree with it.
    let host = null
    let pressure = null
    try {
      const snapshot = ctx.get('sessionProjections')?.snapshot?.(session)
      if (snapshot !== null && snapshot !== undefined) {
        host = snapshot.values?.contextBreakdown ?? null
        pressure = snapshot.values?.contextPressure ?? null
      }
    } catch {
      host = null
    }
    // The host keeps the three compartments one level down, under `breakdown`;
    // reading them from the top level silently reports zeros (fixed in 1.1.1).
    const breakdown = host?.breakdown ?? null
    const buckets = host === null
      ? own.buckets
      : [
        { key: 'system', label: 'System rules', tokens: breakdown?.systemTokens ?? 0 },
        { key: 'toolSchema', label: 'Tool definitions', tokens: breakdown?.toolsTokens ?? 0 },
        { key: 'conversation', label: 'Conversation', tokens: breakdown?.messageTokens ?? 0 },
      ]
    const total = buckets.reduce((sum, bucket) => sum + bucket.tokens, 0)
    for (const bucket of buckets) bucket.share = total > 0 ? bucket.tokens / total : 0
    const contextWindow = Number(pressure?.contextWindow) || 0
    const measured = Number(pressure?.projectedTokens ?? pressure?.pressureTokens) || total
    return {
      sessionId: String(session.id ?? ''),
      source: host === null ? 'aegis' : 'host',
      total,
      contextWindow,
      measured,
      pressureLine: pressureLine({ measured, window: contextWindow, source: host === null ? 'aegis' : 'host' }),
      buckets: buckets.sort((left, right) => right.tokens - left.tokens),
      byType: Object.entries(trail?.totals ?? {}).map(([type, tokens]) => ({ type, tokens })).sort((left, right) => right.tokens - left.tokens),
      heaviest: [...(trail?.events ?? [])].sort((left, right) => right.tokens - left.tokens).slice(0, 10),
      advice: advise({ total, buckets, heaviest: [], toolSchemaTokens: breakdown?.toolsTokens ?? 0 }, {
        contextWindow,
        warnRatio: state.config.contextLens.warnRatio,
        warnTokens: state.config.contextLens.warnTokens,
      }),
      caveat: host === null
        ? 'Estimated by aegis with the fixed heuristic; the host token meter was not available for this session.'
        : 'Composition estimate from the host token meter; not a billing figure.',
    }
  }

  // The tool definitions, registered as plain objects so no host package import
  // is needed. The registry distinguishes two schema languages and this is the
  // single easiest mistake to make:
  //   - `parameters` is a PROPERTY MAP, not a JSON Schema object: it is the
  //     implicit open object root, keyed by parameter name, with requiredness as
  //     a per-property `required: true` annotation. The host compiles it with
  //     `parameterSchemaSpecToJsonSchema`, so writing `{type:'object',
  //     properties:{…}}` here would turn `properties` into a parameter name and
  //     ship a malformed schema to the model ("required: true is not of type
  //     array").
  //   - a nested object property needs `{ type:'object', properties:{…},
  //     additionalProperties: boolean }` (openness is mandatory).
  //   - `output.schema` is a raw JSON Schema subset: `required` is an array of
  //     names, and only type/oneOf/properties/required/additionalProperties/
  //     items/enum/const plus annotations are accepted.
  const textOutput = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
  }

  /** Build every tool this plugin exposes. Called once, inside the tools scope. */
  function buildTools() {
    return [
      {
        name: 'aegis_status',
        description: 'Report the dsh-aegis governance switches, the services it found, and any breaker trips. Read-only.',
        parameters: {},
        output: textOutput,
        async execute() {
          return { text: renderStatus(state, guardrail, trailHandle !== null) }
        },
        presentCall: () => ({ card: 'generic', title: 'Aegis status', kind: 'other' }),
      },
      {
        name: 'aegis_scan',
        description: 'Statically audit a plugin/package directory for capability risk (subprocess, file deletion, network egress, env reads, install scripts, native binaries). Read-only: it never runs or imports the target.',
        parameters: {
          path: { type: 'string', required: true, description: 'Absolute path of the package directory to audit.' },
          includeNodeModules: { type: 'boolean', description: 'Also scan node_modules (slow, noisy; default false).' },
        },
        output: textOutput,
        async execute(args) {
          if (state.config.enabled === false) return { text: 'dsh-aegis is disabled (enabled: false in the plugin config).' }
          const report = auditPackage(String(args.path), { includeNodeModules: args.includeNodeModules === true })
          return { text: renderAudit(report) }
        },
        presentCall: (args) => ({ card: 'generic', title: `Audit ${preview(args?.path, 60)}`, kind: 'other' }),
      },
      {
        name: 'aegis_diff',
        description: 'Audit a working-tree diff: removed assertions/tests, new dependencies, module-boundary spread, sensitive paths — and map each changed file back to the tool calls that touched it in this session. Read-only.',
        parameters: {
          root: { type: 'string', description: 'Workspace root used for `git diff -U0` when no diff text is supplied.' },
          base: { type: 'string', description: 'Git ref to diff against (default HEAD); a repository without commits falls back to the worktree diff.' },
          diff: { type: 'string', description: 'Raw unified diff text to audit instead of running git.' },
          diffFile: { type: 'string', description: 'Path to a unified diff file to audit instead of running git.' },
          boundaryThreshold: { type: 'number', description: 'Report when the diff spans more top-level groups than this (default 3).' },
          largeChange: { type: 'number', description: 'Report when added+removed lines exceed this (default 500).' },
        },
        output: textOutput,
        async execute(args, exec) {
          if (state.config.enabled === false) return { text: 'dsh-aegis is disabled (enabled: false in the plugin config).' }
          if (guardrail.moduleActive('guard') === false) return { text: 'the guard module is switched off.' }
          const base = typeof args.base === 'string' && args.base.trim().length > 0 ? args.base.trim() : 'HEAD'
          let text = typeof args.diff === 'string' ? args.diff : null
          let source = 'inline diff'
          if (text === null && typeof args.diffFile === 'string') {
            try {
              text = readFileSync(args.diffFile, 'utf8')
              source = args.diffFile
            } catch (error) {
              return { text: `Cannot read ${args.diffFile}: ${error?.message ?? error}` }
            }
          }
          if (text === null) {
            const root = typeof args.root === 'string' && args.root.length > 0 ? args.root : String(exec?.cwd ?? process.cwd())
            const captured = captureGitDiff(root, base)
            if (captured.ok !== true) return { text: captured.text }
            text = captured.text
            source = `git diff ${base} in ${root}`
            if (text.trim().length === 0) {
              return { text: `No tracked changes in ${root} (base ${base}). Untracked files are not included — stage them first, or pass the diff text explicitly via \`diff\` / \`diffFile\`.` }
            }
          }
          const calls = trailOf(exec?.agent?.session)?.calls ?? []
          const analysis = analyzeDiff(text, { calls, boundaryThreshold: args.boundaryThreshold, largeChange: args.largeChange })
          return { text: renderDiffReport(analysis, { source, calls }) }
        },
        presentCall: () => ({ card: 'generic', title: 'Aegis diff audit', kind: 'other' }),
      },
      {
        name: 'aegis_mcp',
        description: 'Scan the global MCP config file (dsh-mcp.json) for capability risk: stdio command/args/cwd, streamable-http url/headers, registry launchers, pipe-to-shell and embedded credentials. Static and read-only; credential values are never printed.',
        parameters: {
          path: { type: 'string', description: 'Explicit JSON path (default: <DSH home>/dsh-mcp.json).' },
        },
        output: textOutput,
        async execute(args) {
          if (state.config.enabled === false) return { text: 'dsh-aegis is disabled (enabled: false in the plugin config).' }
          if (guardrail.moduleActive('guard') === false) return { text: 'the guard module is switched off.' }
          const file = typeof args?.path === 'string' && args.path.length > 0 ? args.path : `${state.paths.home}/${MCP_CONFIG_NAME}`
          if (!existsSync(file)) {
            const tried = typeof args?.path === 'string' && args.path.length > 0 ? `at ${file}` : `at <home>/${MCP_CONFIG_NAME}`
            return { text: `No MCP config file ${tried}.` }
          }
          let parsed
          try {
            parsed = JSON.parse(readFileSync(file, 'utf8'))
          } catch (error) {
            return { text: `Cannot parse ${file}: ${error?.message ?? error}` }
          }
          const result = scanMcpJson({ path: file, parsed, home: state.paths.home })
          return { text: renderMcpReport(result) }
        },
        presentCall: () => ({ card: 'generic', title: 'Aegis MCP audit', kind: 'other' }),
      },
      {
        name: 'aegis_baseline',
        description: 'Check the current profile and workspace for security-baseline problems: danger-full-access, relaxed approval, literal credentials in the patch, project .env, linked packages. Read-only.',
        parameters: {},
        output: textOutput,
        async execute(_args, exec) {
          const profile = safeGet(ctx, 'profileContext')
          const report = baselineCheck({
            profileDir: profile?.dir,
            homeDir: profile?.home ?? state.paths.home,
            workspaceDir: typeof exec?.cwd === 'string' && exec.cwd.length > 0 ? exec.cwd : undefined,
          })
          return { text: renderBaseline(report) }
        },
        presentCall: () => ({ card: 'generic', title: 'Aegis baseline', kind: 'other' }),
      },
      {
        name: 'aegis_context',
        description: 'Break the current context down by system rules, tool definitions, conversation and tool output, with concrete saving advice. Uses the host token meter when available.',
        parameters: {},
        output: textOutput,
        async execute(_args, exec) {
          const session = exec?.agent?.session
          const report = reportFor(session)
          if (report === null) return { text: 'No session is available for this call (it was not made by an agent).' }
          return { text: formatReport(report, { contextWindow: report.contextWindow }) }
        },
        presentCall: () => ({ card: 'generic', title: 'Context breakdown', kind: 'other' }),
      },
      {
        name: 'aegis_checkpoint',
        description: 'Snapshot, list or plan a replay for this session. A snapshot records the boundary facts, recent tool calls and touched files — it is a resume point, not a workspace backup. Use it before a long or risky sequence.',
        parameters: {
          action: { type: 'string', required: true, enum: ['create', 'list', 'plan', 'clear'], description: 'create a snapshot, list them, plan a replay, or clear this session\'s snapshots.' },
          label: { type: 'string', description: 'Snapshot label (default "manual").' },
          note: { type: 'string', description: 'Free-text note stored with the snapshot.' },
          snapshotId: { type: 'string', description: 'Target snapshot for `plan`.' },
          callIndex: { type: 'integer', description: 'Which recorded call to re-issue in `plan` (default: the last one).' },
          arguments: { type: 'json', description: 'Replacement arguments for the planned call.' },
        },
        output: textOutput,
        async execute(args, exec) {
          if (state.config.enabled === false) return { text: 'dsh-aegis is disabled.' }
          if (guardrail.moduleActive('checkpoint') === false) return { text: 'the checkpoint module is switched off.' }
          const session = exec?.agent?.session
          const sessionId = String(session?.id ?? '')
          if (sessionId.length === 0) return { text: 'aegis_checkpoint needs an owning agent session.' }
          const action = String(args.action)
          if (action === 'create') {
            const captured = captureSessionSnapshot(snapshots, state, session, { label: args.label ?? 'manual', note: args.note ?? '' })
            if (captured.ok !== true) return { text: captured.text }
            return { text: `${captured.text}\n  stored in ${state.paths.snapshots}` }
          }
          if (action === 'list') {
            const list = snapshots.list(sessionId)
            if (list.length === 0) return { text: 'No snapshots for this session yet.' }
            const lines = [`${list.length} snapshot(s) for this session:`]
            for (const entry of list) {
              lines.push(`  ${entry.id}  ${entry.label}  turn ${entry.turn ?? '?'} step ${entry.step ?? '?'}  ${entry.callCount} calls${entry.note ? `  — ${entry.note}` : ''}`)
            }
            lines.push(`  stored in ${state.paths.snapshots}`)
            return { text: lines.join('\n') }
          }
          if (action === 'plan') {
            const list = snapshots.list(sessionId)
            const target = args.snapshotId !== undefined
              ? list.find(entry => entry.id === args.snapshotId)
              : list.at(-1)
            if (target === undefined) return { text: `No snapshot ${args.snapshotId ?? '(latest)'} for this session.` }
            const record = snapshots.read(sessionId, target.id)
            const plan = buildReplayPlan(record, { callIndex: args.callIndex, argumentsOverride: args.arguments })
            if (!plan.ok) return { text: `Cannot plan a replay: ${plan.reason}` }
            return { text: renderReplayPlan(plan, target) }
          }
          if (action === 'clear') {
            const cleared = snapshots.clearSession(sessionId)
            return { text: cleared ? 'Cleared this session\'s snapshots.' : `Failed to clear: ${snapshots.lastError ?? 'unknown error'}` }
          }
          return { text: `Unknown action "${action}".` }
        },
        presentCall: (args) => ({ card: 'generic', title: `Aegis checkpoint: ${args?.action}`, kind: 'other' }),
      },
      {
        name: 'aegis_bench',
        description: 'Run a local case set against several model/route variants and compare pass rate, latency and tokens. One model call per case: this measures prompt and route quality, not end-to-end task success. Starts a background run; poll with action "recent".',
        parameters: {
          action: { type: 'string', required: true, enum: ['run', 'recent', 'history', 'cancel'], description: 'start a run, read recent results, read persisted history, or cancel the open run.' },
          name: { type: 'string', description: 'Case-set name.' },
          cases: { type: 'json', description: 'Case array: [{ id?, prompt, contains?, notContains?, maxChars? }].' },
          variants: { type: 'json', description: 'Variant array: [{ id?, label?, provider, model, reasoningEffort?, system?, maxTokens? }].' },
          timeoutMs: { type: 'number', description: 'Per-case timeout in ms (capped by config).' },
        },
        output: textOutput,
        async execute(args) {
          if (state.config.enabled === false) return { text: 'dsh-aegis is disabled.' }
          if (guardrail.moduleActive('evalBench') === false) return { text: 'the evalBench module is switched off.' }
          if (state.bench === null) {
            return { text: 'The `llm` service is unavailable in this composition, so no model can be called by the bench.' }
          }
          const action = String(args.action)
          if (action === 'recent') {
            const recent = state.bench.recent(5)
            if (recent.length === 0) {
              return { text: state.bench.current === null ? 'No bench runs yet.' : `A run is in progress: ${state.bench.current.id} (${state.bench.current.caseCount} cases × ${state.bench.current.variantCount} variants).` }
            }
            return { text: recent.map(summary => formatRun(summary)).join('\n\n———\n\n') }
          }
          if (action === 'cancel') {
            const outcome = state.bench.cancel()
            return { text: outcome.ok ? `Cancelling run ${outcome.runId}.` : outcome.error }
          }
          if (action === 'history') {
            const fromDisk = state.bench.results.length > 0
              ? state.bench.results
              : loadBenchHistory(`${state.paths.dataDir}/bench/bench.jsonl`)
            if (fromDisk.length === 0) {
              return { text: 'No bench history yet. Runs are persisted to <dataDir>/bench/bench.jsonl after they finish.' }
            }
            const lines = fromDisk.slice(-10).reverse().map((summary, index) => {
              const when = typeof summary.finishedAt === 'string' ? summary.finishedAt.slice(0, 19) : '?'
              return `  [${fromDisk.length - index}] ${when} · ${summary.name} · ${summary.caseCount} cases × ${summary.variantCount} vars · ${summary.cancelled ? 'cancelled' : summary.winner ? `winner=${summary.winner.label}` : 'no winner'}`
            })
            return { text: [`${fromDisk.length} bench run(s) on record (${state.bench.results.length} in memory):`, ...lines].join('\n') }
          }
          if (action === 'run') {
            const caseSet = normalizeCaseSet({ name: args.name, cases: args.cases })
            const variantList = (Array.isArray(args.variants) ? args.variants : []).map(normalizeVariant)
            if (caseSet.cases.length === 0) return { text: `No usable cases. Rejected: ${JSON.stringify(caseSet.rejected).slice(0, 400)}` }
            if (caseSet.rejected.length > 0) {
              // Report the rejects rather than silently dropping them.
              state.notice = { kind: 'bench-input', reason: `${caseSet.rejected.length} case(s) rejected` }
            }
            const outcome = state.bench.start({ caseSet, variants: variantList, timeoutMs: args.timeoutMs })
            if (outcome.ok !== true) return { text: `Cannot start: ${outcome.error}` }
            return {
              text: [
                `Bench run ${outcome.runId} started: ${outcome.cases} cases × ${outcome.variants} variants (timeout ${outcome.timeoutMs} ms per case).`,
                caseSet.rejected.length > 0 ? `Skipped ${caseSet.rejected.length} unusable case(s): ${JSON.stringify(caseSet.rejected).slice(0, 300)}` : '',
                'This runs in the background; call `aegis_bench` with action "recent" to read the result.',
              ].filter(Boolean).join('\n'),
            }
          }
          return { text: `Unknown action "${action}".` }
        },
        presentCall: (args) => ({ card: 'generic', title: `Aegis bench: ${args?.action}`, kind: 'other' }),
      },
    ]
  }

  // ------------------------------------------------------- policy integration

  /** Whether the high-risk gate is off: master switch, the guard module, or the mode. */
  function gateIsOff() {
    return guardrail.active === false
      || guardrail.moduleActive('guard') === false
      || state.config.gate.mode === 'off'
  }

  /** Install the tool-pipeline listeners on whatever context owns them. */
  function installPolicy(scope) {
    // 1. Pre-execute: loop/budget breaker, then the high-risk gate.
    scope.on('tools/pre-execute', async (exec, next) => {
      if (!guardrail.active) return next()
      const sessionId = String(exec.agent?.id ?? 'unknown')
      try {
        const breaker = guardrail.observeCall({ agent: exec.agent, toolName: exec.name, args: exec.arguments })
        if (breaker.trip !== null) {
          recordDecision(sessionId, {
            at: Date.now(),
            tool: exec.name,
            kind: 'breaker',
            trip: breaker.trip.kind,
            reason: breaker.trip.reason,
            action: guardrail.shouldHalt() ? 'deny' : 'record',
          })
          if (guardrail.shouldHalt()) {
            guardrail.observeDenial(exec.agent)
            return { kind: 'deny', reason: `aegis breaker (${breaker.trip.kind}): ${breaker.trip.reason}` }
          }
        }

        if (gateIsOff() === false) {
          const classification = classifyCall({ toolName: exec.name, args: exec.arguments, config: state.config.gate })
          const mode = state.config.gate.mode
          const decision = gateDecision(classification, mode)
          if (decision !== 'allow') {
            recordDecision(sessionId, {
              at: Date.now(),
              tool: exec.name,
              kind: 'gate',
              level: classification.level,
              reasons: classification.reasons,
              action: decision,
            })
          }
          // Auto-snapshot before a call the gate considers dangerous. This is
          // the whole point of the coupling: the resume point exists before the
          // destructive action, not after it failed.
          if (riskRank(classification.level) >= riskRank('high') && guardrail.moduleActive('checkpoint')) {
            autoSnapshot(exec, classification)
          }
          if (decision === 'deny') {
            guardrail.observeDenial(exec.agent)
            return {
              kind: 'deny',
              reason: `aegis gate blocked this call (${classification.level}): ${classification.reasons.join('; ') || 'deny rule matched'}. `
                + 'Disable the rule in the Aegis gate settings, or add the tool to the allow list, if this was intended.',
            }
          }
          if (decision === 'ask') {
            return {
              kind: 'ask',
              reason: `aegis: ${classification.level}-risk call to ${exec.name}`,
              displayReason: {
                en: `Aegis: allow this ${classification.level}-risk call to ${exec.name}? ${classification.reasons[0] ?? ''}`,
                zh: `Aegis：允许这次 ${classification.level} 风险的 ${exec.name} 调用吗？${classification.reasons[0] ?? ''}`,
              },
            }
          }
        }
      } catch (error) {
        // A broken classifier must never block a legitimate call.
        recordDecision(sessionId, { at: Date.now(), tool: String(exec.name), kind: 'error', reason: errorLine(error), action: 'allow' })
      }
      return next()
    })

    // 2. Result observer: advances the failure chain and records outcomes.
    scope.on('tools/result', (exec, result) => {
      if (!guardrail.active) return
      try {
        const sessionId = String(exec.agent?.id ?? 'unknown')
        const breaker = guardrail.observeOutcome({
          agent: exec.agent,
          toolName: exec.name,
          failed: result.isError === true,
          errorCode: result.error?.info?.code,
          errorName: result.error?.info?.name,
        })
        if (breaker.trip !== null) {
          recordDecision(sessionId, {
            at: Date.now(),
            tool: exec.name,
            kind: 'breaker',
            trip: breaker.trip.kind,
            reason: breaker.trip.reason,
            action: guardrail.shouldHalt() ? 'deny-next' : 'record',
          })
        }
        // Token usage is estimated from what the trail already prices (message
        // tokens + preview lengths), a local heuristic that never leaves the
        // machine. Host usage would be authoritative, but this keeps the plugin
        // independent of the host's exact usage envelope.
        const trail = trailOf(exec.agent?.session)
        const used = (trail?.totals ?? {})['tool/result'] ?? 0
        const tokenTrip = guardrail.observeTokens(exec.agent, used)
        if (tokenTrip !== null && guardrail.shouldHalt()) {
          recordDecision(sessionId, {
            at: Date.now(),
            tool: exec.name,
            kind: 'breaker',
            trip: tokenTrip.kind,
            reason: tokenTrip.reason,
            action: 'deny-next',
          })
        }
        if (result.isError === true) {
          recordDecision(sessionId, {
            at: Date.now(),
            tool: exec.name,
            kind: 'failure',
            reason: preview(result.error?.message ?? '', 200),
            action: 'none',
          })
        }
      } catch {
        // observe-only listener
      }
    })

    // 3. Step boundaries: the step budget and the "new user turn re-arms" reset.
    scope.on('agent/pre-step', ({ agent, messages, turn, step }, next) => {
      try {
        if (guardrail.active) {
          const isNewUserTurn = Array.isArray(messages) && messages.some(message => message?.source?.kind === 'user')
          if (isNewUserTurn) guardrail.resetAgent(agent)
          const trip = guardrail.observeBoundary(agent, { turn, step })
          if (trip !== null) {
            recordDecision(String(agent?.id ?? 'unknown'), {
              at: Date.now(),
              tool: '(step)',
              kind: 'breaker',
              trip: trip.kind,
              reason: trip.reason,
              action: guardrail.shouldHalt() ? 'deny-next' : 'record',
            })
          }
        }
      } catch {
        // A counter must not fail step preparation.
      }
      return next()
    })
  }

  /** Take an automatic snapshot before a high-risk call. */
  function autoSnapshot(exec, classification) {
    try {
      const session = exec.agent?.session
      if (session === undefined || session === null) return
      const trail = trailOf(session)
      if (trail === null) return
      const sessionId = String(session.id ?? '')
      const record = createSnapshotRecord({
        sessionId,
        label: `before-${exec.name}`,
        turn: trail.turn,
        step: trail.step,
        events: trail.events.slice(-state.config.snapshot.tailEvents),
        calls: trail.calls,
        files: [...new Set(trail.calls.flatMap(call => call.files ?? []))],
        note: `auto: ${classification.level} risk ${exec.name} — ${classification.reasons.join('; ') || 'baseline risk'}`,
      })
      const written = snapshots.write(record)
      recordDecision(sessionId, {
        at: Date.now(),
        tool: exec.name,
        kind: 'snapshot',
        action: written.error === undefined ? 'created' : 'failed',
        reason: written.error ?? written.id,
      })
    } catch {
      // Never let snapshotting block the call it is protecting.
    }
  }

  // ------------------------------------------------------------------- wiring

  ctx.effect(() => () => {
    // Teardown: drop cached context reports. Snapshots are deliberately left on
    // disk — deleting a user's resume points on unload would be worse than
    // leaving them; README documents the directory so it can be removed by hand.
    state.reports.clear()
  }, 'aegis: teardown')

  // End-of-turn diff audit (autoAudit.enabled). The projection registry drives
  // this synchronously inside the committed `session/event` handling, once per
  // turn/end. It re-uses the same pure analyser as `aegis_diff`; nothing here
  // throws into the session pipeline and the result is only kept in memory.
  function installAutoAudit(scope) {
    if (typeof scope.on !== 'function') return
    /** The configured root wins; otherwise the session's own workspace directory. */
    const auditRoot = (session) => {
      const configured = typeof state.config.autoAudit.root === 'string' ? state.config.autoAudit.root.trim() : ''
      if (configured.length > 0) return configured
      const fromSession = session?.header?.cwd ?? session?.cwd
      if (typeof fromSession === 'string' && fromSession.length > 0) return fromSession
      return process.cwd()
    }
    scope.effect(() => scope.on('session/event', (session, event) => {
      if (state.config.autoAudit.enabled !== true) return
      if (event === null || typeof event !== 'object' || event.type !== 'turn/end') return
      const root = auditRoot(session)
      try {
        const calls = trailOf(session)?.calls ?? []
        let captured
        try {
          captured = captureGitDiff(root, 'HEAD')
        } catch (error) {
          captured = { ok: false, text: `git diff failed: ${error?.message ?? error}` }
        }
        if (captured.ok !== true) {
          state.autoAudit = { at: Date.now(), source: `auto · ${captured.text}`, stats: null, findings: [] }
          return
        }
        if (captured.text.trim().length === 0) {
          state.autoAudit = { at: Date.now(), source: 'auto · no tracked changes', stats: null, findings: [] }
          return
        }
        const analysis = analyzeDiff(captured.text, { calls })
        const hard = analysis.findings.filter(finding => finding.level === 'high' || finding.level === 'critical')
        const limit = state.config.autoAudit.maxFindings
        const shown = hard.length > limit ? hard.slice(0, limit) : hard
        state.autoAudit = {
          at: Date.now(),
          source: `auto · git diff HEAD in ${root.length > 0 ? root : '(workspace)'}`,
          stats: analysis.stats,
          findings: shown.map(finding => ({ id: finding.id, level: finding.level, title: finding.title })),
          totalHard: hard.length,
          truncated: hard.length > limit,
        }
      } catch (error) {
        // An audit failure must never fail the turn.
        state.autoAudit = { at: Date.now(), source: `auto · ${error?.message ?? 'audit failed'}`, stats: null, findings: [] }
      }
    }), 'aegis: end-of-turn diff audit')
  }

  // Session projections: the trail every other feature reads.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionProjections'], (scope) => {
      state.services.sessionProjections = true
      scope.effect(() => {
        let disposed = false
        const registration = scope.sessionProjections.register(definition)
        Promise.resolve(registration).then((handle) => {
          if (disposed) {
            void handle.dispose?.()
            return
          }
          trailHandle = handle
        }, (error) => {
          state.notice = { kind: 'projection-error', reason: errorLine(error) }
          try {
            ctx.logger?.warn?.(`aegis: session projection unavailable: ${errorLine(error)}`)
          } catch {
            // logging is best-effort
          }
        })
        return () => {
          disposed = true
          trailHandle = null
        }
      }, 'aegis: trail projection')
    })
  }

  // End-of-turn diff audit: drive it inside the same projection scope so the
  // session-by-session `session/event` feed is the single subscription.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionProjections'], (scope) => {
      installAutoAudit(scope)
    })
  }

  // Tools.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      state.services.tools = true
      scope.effect(() => {
        const disposers = []
        for (const tool of buildTools()) {
          try {
            disposers.push(scope.tools.register(tool))
          } catch (error) {
            state.notice = { kind: 'tool-registration-error', reason: `${tool.name}: ${errorLine(error)}` }
          }
        }
        return () => {
          for (const dispose of disposers) {
            try {
              dispose()
            } catch {
              // disposal races are reaped by context teardown
            }
          }
        }
      }, 'aegis: tools')
    })
  }

  // LLM, for the bench.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['llm'], (scope) => {
      state.services.llm = true
      state.bench = new EvalBench({
        llm: scope.llm,
        config: state.config.evalBench,
        historyFile: `${state.paths.dataDir}/bench/bench.jsonl`,
      })
    })
  }

  // Policy listeners: they only need `on`, which every context has.
  if (typeof ctx.on === 'function') installPolicy(ctx)

  // Human command: the floating switch and the keyboard both land here.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (scope) => {
      state.services.commands = true
      scope.effect(() => scope.commands.register({
        definitionId: 'dsh-aegis:command',
        name: 'aegis',
        description: 'Show or switch the AEGIS guardrail, take a checkpoint, or clean up state (status | on | off | toggle | checkpoint | cleanup)',
        handler: (invocation) => runAegisCommand(invocation, guardrail, state, {
          snapshot: () => captureSessionSnapshot(snapshots, state, invocation?.agent?.session, { label: 'command' }),
          cleanup: () => cleanupAegisState(state, snapshots),
        }),
      }), 'aegis: /aegis command')
    })
  }

  // Expose a tiny service so another plugin (or a test) can read the state.
  try {
    if (typeof ctx.provide === 'function') {
      ctx.provide('aegis', {
        status: () => guardrail.status(),
        config: () => state.config,
        paths: state.paths,
        decisions: (sessionId) => readDecisions(sessionId),
        setMaster: (on) => guardrail.setMasterPersonal(on),
        snapshots,
      })
    }
  } catch {
    // A duplicate service name from a stale reload is not fatal.
  }
}

/** Clear in-memory decisions and the on-disk bench history; snapshots are kept. */
function cleanupAegisState(state, snapshots) {
  const removed = []
  state.decisions.clear()
  removed.push('decisions (memory)')
  if (typeof state.bench?.clearHistory === 'function') state.bench.clearHistory()
  removed.push('bench history')
  return { ok: true, text: `Cleared ${removed.join(', ')}. Snapshots are kept; use \`/aegis checkpoint clear\` or aegis_checkpoint action=clear to remove them.` }
}

/** `ctx.get` that never throws. */
function safeGet(ctx, key) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(key) : undefined
  } catch {
    return undefined
  }
}

/** Run one `/aegis` invocation: `status` (default), `on`, `off`, `toggle`, `checkpoint` or `cleanup`. */
function runAegisCommand(invocation, guardrail, state, env = {}) {
  const sub = String(invocation?.rawInput ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  const status = guardrail.status()
  switch (sub) {
    case '':
    case 'status':
      return { kind: 'success', text: renderStatus(state, guardrail, state.services.sessionProjections === true) }
    case 'on':
    case 'enable':
      guardrail.setMasterPersonal(true)
      return { kind: 'success', text: 'AEGIS guardrail ON.' }
    case 'off':
    case 'disable':
      guardrail.setMasterPersonal(false)
      return { kind: 'success', text: 'AEGIS guardrail OFF (inert; the tools still answer).' }
    case 'toggle':
      guardrail.setMasterPersonal(status.active === false)
      return { kind: 'success', text: `AEGIS guardrail ${status.active ? 'OFF' : 'ON'}.` }
    case 'checkpoint':
    case 'snap': {
      if (guardrail.moduleActive('checkpoint') === false) return { kind: 'error', text: 'the checkpoint module is switched off.' }
      const captured = typeof env.snapshot === 'function'
        ? env.snapshot()
        : { ok: false, text: 'snapshot failed: no checkpoint surface in this composition' }
      if (captured.ok !== true) return { kind: 'error', text: captured.text }
      return { kind: 'success', text: captured.text }
    }
    case 'cleanup': {
      // Friendly reset: clear in-memory decisions and the on-disk bench history.
      // Snapshots are deliberately kept so resume points survive; use
      // `aegis_checkpoint action=clear` to remove them explicitly.
      if (typeof env.cleanup !== 'function') return { kind: 'error', text: 'cleanup failed: no cleanup surface in this composition' }
      const result = env.cleanup()
      return result.ok === true ? { kind: 'success', text: result.text } : { kind: 'error', text: result.text }
    }
    default:
      return { kind: 'error', text: 'Usage: /aegis [status|on|off|toggle|checkpoint|cleanup]' }
  }
}

// ------------------------------------------------------------------ renderers

/** Capture `git diff -U0` for a working tree; never throws, returns {ok, text}. */
function captureGitDiff(root, base) {
  const ref = typeof base === 'string' && base.trim().length > 0 ? base.trim() : 'HEAD'
  const run = args => spawnSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true })
  let result = run(['-C', root, 'diff', '--no-color', '--unified=0', ref, '--'])
  if (result.error !== undefined) return { ok: false, text: `Cannot run git: ${result.error.message}` }
  if (result.status !== 0) {
    // A repository without a commit has no HEAD: fall back to the worktree diff.
    result = run(['-C', root, 'diff', '--no-color', '--unified=0', '--'])
    if (result.status !== 0) {
      const detail = String(result.stderr ?? '').trim().slice(0, 400)
      return { ok: false, text: `git diff failed: ${detail.length > 0 ? detail : `exit ${result.status}`}` }
    }
  }
  return { ok: true, text: String(result.stdout ?? '') }
}

/** Short text status for `aegis_status`. */
function renderStatus(state, guardrail, hasProjection) {
  const status = guardrail.status()
  const lines = []
  lines.push(`dsh-aegis ${status.active ? 'active' : 'INERT'} · instance ${state.id}`)
  lines.push(`profile ${state.paths.profileName} · state ${state.paths.dataDir}`)
  lines.push('')
  lines.push(`modules: ${Object.entries(status.modules).map(([key, on]) => `${key}=${on ? 'on' : 'off'}`).join(' ')}`)
  lines.push(`breaker: mode=${status.breaker.mode} repeat>=${status.breaker.repeatThreshold} failures>=${status.breaker.failureThreshold} deny>=${status.breaker.denialThreshold} steps/turn=${status.breaker.maxStepsPerTurn || 'unlimited'} calls/session=${status.breaker.maxCallsPerSession || 'unlimited'}`)
  lines.push(`gate: mode=${status.gate.mode} deny=${status.gate.denyRules} patterns=${status.gate.patternRules} allow=${status.gate.allowRules}`)
  lines.push(`services: ${Object.entries(state.services).filter(([, found]) => found).map(([key]) => key).join(', ') || 'none'}${hasProjection ? '' : ' (session projections unavailable: snapshots and context reports are degraded)'}`)
  if (status.trips.length > 0) {
    lines.push('')
    lines.push('recent trips:')
    for (const trip of status.trips.slice(-5)) lines.push(`  [${trip.kind}] ${trip.reason}`)
  }
  if (state.notice) lines.push('', `notice: [${state.notice.kind}] ${state.notice.reason ?? ''}`)
  if (state.autoAudit && state.autoAudit.at > 0) {
    lines.push('', 'last end-of-turn diff audit:')
    lines.push(`  ${state.autoAudit.source}`)
    if (state.autoAudit.stats !== null) {
      lines.push(`  ${state.autoAudit.stats.files} file(s), +${state.autoAudit.stats.additions}/-${state.autoAudit.stats.deletions}, ${state.autoAudit.stats.groups.length} group(s)`)
    }
    if (state.autoAudit.findings.length === 0) {
      lines.push('  no high/critical findings')
    } else {
      lines.push(`  ${state.autoAudit.findings.length} high/critical finding(s)${state.autoAudit.totalHard > state.autoAudit.findings.length ? ` (of ${state.autoAudit.totalHard})` : ''}:`)
      for (const finding of state.autoAudit.findings) lines.push(`    ${finding.level.toUpperCase().padEnd(8)} ${finding.id}  ${finding.title}`)
    }
    if (state.autoAudit.truncated === true) lines.push('  (more findings hidden; run aegis_diff for the full report)')
  }
  return lines.join('\n')
}

/** Short text for one audit report. */
function renderAudit(report) {
  if (report.ok !== true) return `Audit failed: ${report.error}`
  const lines = []
  lines.push(`Audit ${report.name ?? '(loose sources)'}${report.version ? `@${report.version}` : ''} — level: ${report.level.toUpperCase()}`)
  lines.push(`  ${report.scannedFiles}/${report.totalFiles} files, ${report.bytesLabel}, ${report.dependencyCount} dependencies${report.hasInstallScripts ? ', HAS install scripts' : ''}`)
  if (report.findings.length === 0) {
    lines.push('  no capability signals found')
  } else {
    lines.push(`  ${report.findings.length} finding(s) across ${report.capabilities.length} capabilities:`)
    for (const finding of report.findings.slice(0, 20)) {
      lines.push(`    [${finding.severity}] ${finding.label} — ${finding.file}${finding.line > 0 ? `:${finding.line}` : ''}`)
      if (finding.snippet) lines.push(`        ${preview(finding.snippet, 120)}`)
    }
    if (report.findings.length > 20) lines.push(`    … ${report.findings.length - 20} more (raise the limit with the includeNodeModules flag; see aegis_scan output)`)
  }
  lines.push('')
  for (const caveat of report.caveats) lines.push(`  · ${caveat}`)
  return lines.join('\n')
}

/** Short text for the baseline report. */
function renderBaseline(report) {
  const lines = [`Baseline check — level: ${report.level.toUpperCase()}`]
  if (report.findings.length === 0) lines.push('  no baseline problems found')
  for (const finding of report.findings) lines.push(`  [${finding.severity}] ${finding.label}\n      ${finding.detail}`)
  lines.push('')
  for (const caveat of report.caveats) lines.push(`  · ${caveat}`)
  return lines.join('\n')
}

/** Short text for a replay plan. */
function renderReplayPlan(plan, target) {
  const lines = []
  lines.push(`Replay plan from snapshot ${target.id} (${target.label})`)
  lines.push(`  re-issue: ${plan.tool}`)
  lines.push(`  arguments: ${preview(JSON.stringify(plan.arguments), 600)}`)
  if (plan.files.length > 0) lines.push(`  touched files: ${plan.files.slice(0, 10).join(', ')}`)
  if (plan.laterCalls.length > 0) {
    lines.push(`  calls after this point that will not be repeated automatically: ${plan.laterCalls.length}`)
    for (const call of plan.laterCalls.slice(0, 6)) lines.push(`    ${call.name} ${preview(JSON.stringify(call.arguments), 100)}`)
  }
  lines.push('')
  lines.push(`  ${plan.note}`)
  lines.push('  The snapshot records boundary facts and touched paths only; it is not a file backup.')
  return lines.join('\n')
}

export { summarizeSnapshot }
