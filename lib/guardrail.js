/**
 * Global guardrail: the one master switch, the per-module switches, loop
 * detection, and the budget/step circuit breaker.
 *
 * Design rules that matter operationally:
 *   - `enabled: false` or `breaker.mode: 'bypass'` makes every module inert in
 *     one edit, without unloading the plugin (this is the "let it through"
 *     escape hatch the plan requires).
 *   - The breaker never throws into the host pipeline. A guard that throws
 *     would fail the tool call with a confusing error, so every decision is
 *     produced by plain data comparison.
 *   - All state is per agent and lives in memory; nothing is written here.
 */
import { canonicalize, clamp, matchesAny, preview, readConfig, shortHash } from './util.js'

/** Breaker modes. `off` records only; `warn` injects a reminder; `halt` denies the call. */
export const BREAKER_MODES = ['off', 'warn', 'halt']

/** Gate modes for the high-risk action policy. */
export const GATE_MODES = ['off', 'audit', 'enforce']

/** Module keys, in a stable order used by status output and the UI. */
export const MODULE_KEYS = ['guard', 'checkpoint', 'contextLens', 'evalBench']

/** Default configuration of the guardrail (all fields overridable from the patch). */
export function guardrailDefaults() {
  return {
    /** Master switch: false makes every module inert. */
    enabled: true,
    /** Per-module switches. */
    modules: { guard: true, checkpoint: true, contextLens: true, evalBench: true },
    breaker: {
      mode: 'off',
      /** Consecutive identical (tool, arguments) calls that count as a loop. */
      repeatThreshold: 5,
      /** Tool failures with the same (tool, error) identity that count as a loop. */
      failureThreshold: 4,
      /** Denied calls per agent before the breaker escalates to halt regardless of mode. */
      denialThreshold: 8,
      /** Maximum steps in one turn. 0 disables. */
      maxStepsPerTurn: 0,
      /** Maximum tool calls in one session. 0 disables. */
      maxCallsPerSession: 0,
      /** Maximum estimated tokens spent in one turn. 0 disables. */
      maxTokensPerTurn: 0,
      /** Maximum estimated tokens spent in one session. 0 disables. */
      maxTokensPerSession: 0,
      /** Tools watched for repeats; empty tracks every tool. */
      include: [],
      /** Tools transparent to the repeat chain (neither count nor reset). */
      exclude: [],
    },
    gate: {
      mode: 'audit',
      /** Tools whose calls are classified as high risk even without a matching pattern. */
      deny: [],
      /** Path/command patterns that raise the risk level. */
      patterns: [],
      /** Explicit allow rules that win over every deny rule. */
      allow: [],
    },
    snapshot: {
      /** Maximum retained snapshots per session before pruning. */
      keep: 20,
      /** Events to capture in the tail of each snapshot. */
      tailEvents: 40,
    },
    contextLens: {
      /** Warn when measured pressure exceeds this share of the context window. */
      warnRatio: 0.72,
      /** Warn when the measured total exceeds this many tokens regardless of ratio. */
      warnTokens: 0,
    },
    evalBench: {
      /** Hard cap on cases per run; keeps a stray config from burning a budget. */
      maxCases: 50,
      /** Default timeout per case, ms. */
      timeoutMs: 120000,
    },
    autoAudit: {
      /** When true, a diff audit runs at the end of each agent turn. */
      enabled: false,
      /** The maximum number of hard findings per turn that may report a diff. */
      maxFindings: 5,
      /** Workspace root for the git diff; empty disables the git path (the last inline diff is re-audited instead). */
      root: '',
    },
    mcpDefaults: {
      /** Non-loopback HTTP(S) endpoints are flagged. */
      flagRemoteUrls: true,
      /** Include env/header key names in the report but never values. */
      includeNames: true,
    },
  }
}

/** Merge a patch config over the defaults, ignoring unknown keys but keeping declared ones. */
export function resolveGuardrailConfig(config) {
  const defaults = guardrailDefaults()
  const raw = readConfig(config)
  const modules = raw.modules && typeof raw.modules === 'object' ? raw.modules : {}
  const breaker = raw.breaker && typeof raw.breaker === 'object' ? raw.breaker : {}
  const gate = raw.gate && typeof raw.gate === 'object' ? raw.gate : {}
  const snapshot = raw.snapshot && typeof raw.snapshot === 'object' ? raw.snapshot : {}
  const contextLens = raw.contextLens && typeof raw.contextLens === 'object' ? raw.contextLens : {}
  const evalBench = raw.evalBench && typeof raw.evalBench === 'object' ? raw.evalBench : {}
  const autoAudit = raw.autoAudit && typeof raw.autoAudit === 'object' ? raw.autoAudit : {}
  const mcpDefaults = raw.mcpDefaults && typeof raw.mcpDefaults === 'object' ? raw.mcpDefaults : {}
  const resolvedModules = {}
  for (const key of MODULE_KEYS) {
    resolvedModules[key] = modules[key] === undefined ? defaults.modules[key] : modules[key] !== false
  }
  return {
    enabled: raw.enabled === undefined ? defaults.enabled : raw.enabled !== false,
    modules: resolvedModules,
    breaker: {
      mode: BREAKER_MODES.includes(breaker.mode) ? breaker.mode : defaults.breaker.mode,
      repeatThreshold: clamp(breaker.repeatThreshold, 2, 100, defaults.breaker.repeatThreshold),
      failureThreshold: clamp(breaker.failureThreshold, 2, 100, defaults.breaker.failureThreshold),
      denialThreshold: clamp(breaker.denialThreshold, 1, 1000, defaults.breaker.denialThreshold),
      maxStepsPerTurn: clamp(breaker.maxStepsPerTurn, 0, 10000, 0),
      maxCallsPerSession: clamp(breaker.maxCallsPerSession, 0, 1000000, 0),
      maxTokensPerTurn: clamp(breaker.maxTokensPerTurn, 0, 1000000000, 0),
      maxTokensPerSession: clamp(breaker.maxTokensPerSession, 0, 1000000000, 0),
      include: Array.isArray(breaker.include) ? breaker.include.map(String) : [],
      exclude: Array.isArray(breaker.exclude) ? breaker.exclude.map(String) : [],
    },
    gate: {
      mode: GATE_MODES.includes(gate.mode) ? gate.mode : defaults.gate.mode,
      deny: Array.isArray(gate.deny) ? gate.deny.map(String) : [],
      patterns: Array.isArray(gate.patterns) ? gate.patterns.map(String) : [],
      allow: Array.isArray(gate.allow) ? gate.allow.map(String) : [],
    },
    snapshot: {
      keep: clamp(snapshot.keep, 1, 500, defaults.snapshot.keep),
      tailEvents: clamp(snapshot.tailEvents, 5, 500, defaults.snapshot.tailEvents),
    },
    contextLens: {
      warnRatio: clamp(contextLens.warnRatio, 0.1, 1, defaults.contextLens.warnRatio),
      warnTokens: clamp(contextLens.warnTokens, 0, 100000000, 0),
    },
    evalBench: {
      maxCases: clamp(evalBench.maxCases, 1, 500, defaults.evalBench.maxCases),
      timeoutMs: clamp(evalBench.timeoutMs, 1000, 3600000, defaults.evalBench.timeoutMs),
    },
    autoAudit: {
      enabled: autoAudit.enabled === undefined ? defaults.autoAudit.enabled : autoAudit.enabled !== false,
      maxFindings: clamp(autoAudit.maxFindings, 1, 50, defaults.autoAudit.maxFindings),
      root: typeof autoAudit.root === 'string' ? autoAudit.root.trim() : defaults.autoAudit.root,
    },
    mcpDefaults: {
      flagRemoteUrls: mcpDefaults.flagRemoteUrls === undefined ? defaults.mcpDefaults.flagRemoteUrls : mcpDefaults.flagRemoteUrls !== false,
      includeNames: mcpDefaults.includeNames === undefined ? defaults.mcpDefaults.includeNames : mcpDefaults.includeNames !== false,
    },
  }
}

/** One agent's live counters. Everything here is derived from observed calls; nothing is persisted. */
function freshAgentState() {
  return {
    /** Consecutive identical (tool, canonical arguments) chain. */
    chainKey: null,
    chainCount: 0,
    /** Consecutive identical failures, keyed by tool + error identity. */
    failureKey: null,
    failureCount: 0,
    /** Steps observed in the open turn and turns seen. */
    turn: 0,
    step: 0,
    stepCount: 0,
    calls: 0,
    denials: 0,
    /** Estimated tokens spent in the open turn and the whole session. */
    turnTokens: 0,
    sessionTokens: 0,
    /** Non-null once the breaker has tripped; cleared by `resetAgent` or a new user turn. */
    tripped: null,
  }
}

/**
 * The global guardrail instance.
 *
 * It owns the master switches and the mutation of per-agent counters; the
 * policy modules ask it for a decision instead of keeping their own state.
 */
export class Guardrail {
  /**
   * @param {object} config - resolved plugin config (see {@link resolveGuardrailConfig}).
   * @param {object} [hooks] - `onTrip(trip)` called once per trip.
   */
  constructor(config, hooks = {}) {
    this.config = config
    this.hooks = hooks
    /** @type {WeakMap<object, ReturnType<typeof freshAgentState>>} */
    this.agents = new WeakMap()
    /** Trips recorded for status output, newest last. */
    this.trips = []
    /** Global override set by the UI: false forces every module inert for this process. */
    this.masterOverride = true
  }

  /** Whether the whole plugin may do anything at all (master switch and no override). */
  get active() {
    return this.config.enabled && this.masterOverride
  }

  /** Whether one module may act. */
  moduleActive(key) {
    return this.active && this.config.modules[key] === true
  }

  /** Replace the live config (settings form / patch reload). */
  reconfigure(config) {
    this.config = config
  }

  /** Force every module inert (or restore) without touching the persisted config. */
  setMasterPersonal(on) {
    this.masterOverride = on !== false
  }

  /** Fresh counters for one agent, keyed by identity so a disposed agent is collectable. */
  stateOf(agent) {
    if (agent === null || typeof agent !== 'object') return freshAgentState()
    let state = this.agents.get(agent)
    if (state === undefined) {
      state = freshAgentState()
      this.agents.set(agent, state)
    }
    return state
  }

  /** Clear one agent's chain/failure counters (a user interjection ends a repetition). */
  resetAgent(agent) {
    if (agent === null || typeof agent !== 'object') return
    const state = this.agents.get(agent)
    if (state === undefined) return
    state.chainKey = null
    state.chainCount = 0
    state.failureKey = null
    state.failureCount = 0
    state.tripped = null
  }

  /** Raise an agent's estimated token counters. Session total is whole-session; turn total resets on a boundary. */
  observeTokens(agent, amount) {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return
    const state = this.stateOf(agent)
    state.turnTokens += amount
    state.sessionTokens += amount
    const config = this.config.breaker
    if (config.maxTokensPerTurn > 0 && state.turnTokens > config.maxTokensPerTurn) {
      return this.trip(state, 'token-budget', `~${state.turnTokens} tokens spent in this turn exceed the configured cap of ${config.maxTokensPerTurn}`)
    }
    if (config.maxTokensPerSession > 0 && state.sessionTokens > config.maxTokensPerSession) {
      return this.trip(state, 'token-budget', `~${state.sessionTokens} tokens spent in this session exceed the configured cap of ${config.maxTokensPerSession}`)
    }
    return null
  }

  /** Whether a tool participates in loop tracking. */
  tracked(toolName) {
    const { include, exclude } = this.config.breaker
    if (include.length > 0 && !matchesAny(toolName, include)) return false
    return !matchesAny(toolName, exclude)
  }

  /**
   * Record an upcoming tool call and report whether the breaker trips.
   *
   * Counting happens before dispatch so a loop is caught on the call that would
   * repeat it, not one call late.
   *
   * @param {object} input - `{ agent, toolName, args }`.
   * @returns {{ trip: null | { kind: string, reason: string, count: number } }}
   */
  observeCall({ agent, toolName, args }) {
    const state = this.stateOf(agent)
    state.calls += 1
    const config = this.config.breaker
    if (config.maxCallsPerSession > 0 && state.calls > config.maxCallsPerSession) {
      return { trip: this.trip(state, 'call-budget', `${state.calls} tool calls in this session exceed the configured cap of ${config.maxCallsPerSession}`) }
    }
    if (config.maxTokensPerTurn > 0 && state.turnTokens > config.maxTokensPerTurn) {
      return { trip: this.trip(state, 'token-budget', `~${state.turnTokens} tokens spent in this turn exceed the configured cap of ${config.maxTokensPerTurn}`) }
    }
    if (config.maxTokensPerSession > 0 && state.sessionTokens > config.maxTokensPerSession) {
      return { trip: this.trip(state, 'token-budget', `~${state.sessionTokens} tokens spent in this session exceed the configured cap of ${config.maxTokensPerSession}`) }
    }
    if (!this.tracked(toolName)) return { trip: null }
    const key = shortHash(`${toolName}\u0000${canonicalize(args)}`)
    if (state.chainKey === key) state.chainCount += 1
    else {
      state.chainKey = key
      state.chainCount = 1
    }
    if (state.chainCount >= config.repeatThreshold) {
      const sample = preview(canonicalize(args), 120)
      return {
        trip: this.trip(state, 'repeat', `${toolName} called ${state.chainCount} times with identical arguments: ${sample}`),
      }
    }
    return { trip: null }
  }

  /**
   * Record one settled tool outcome. Only failures advance the failure chain.
   * @param {object} input - `{ agent, toolName, failed, errorCode, errorName }`.
   */
  observeOutcome({ agent, toolName, failed, errorCode, errorName }) {
    const state = this.stateOf(agent)
    if (!this.tracked(toolName)) return { trip: null }
    if (!failed) {
      state.failureKey = null
      state.failureCount = 0
      return { trip: null }
    }
    const key = shortHash(`${toolName}\u0000${errorName ?? ''}\u0000${errorCode ?? ''}`)
    if (state.failureKey === key) state.failureCount += 1
    else {
      state.failureKey = key
      state.failureCount = 1
    }
    const config = this.config.breaker
    if (state.failureCount >= config.failureThreshold) {
      return {
        trip: this.trip(state, 'failure-loop', `${toolName} failed ${state.failureCount} consecutive times with the same failure (${errorCode ?? 'unknown'})`),
      }
    }
    return { trip: null }
  }

  /**
   * Record a denial so repeated denied calls escalate.
   *
   * The trip record is created once; later denials keep reporting it, because a
   * breaker that has tripped stays tripped until a new turn or an explicit reset.
   * An "escalate exactly once" consumer reads `trips.length`; a consumer that
   * must refuse work reads the non-null return.
   */
  observeDenial(agent) {
    const state = this.stateOf(agent)
    state.denials += 1
    const config = this.config.breaker
    if (state.tripped !== null) return state.tripped
    if (state.denials >= config.denialThreshold) {
      return this.trip(state, 'denial-storm', `${state.denials} tool calls were denied in this agent; the model is not adapting`)
    }
    return null
  }

  /** The trip currently blocking this agent, if any. */
  activeTrip(agent) {
    return this.stateOf(agent).tripped
  }

  /**
   * Track turn/step boundaries so a step cap can be enforced.
   * @param {object} agent - the agent whose counters advance.
   * @param {{ turn?: number, step?: number }} boundary - the observed boundary.
   */
  observeBoundary(agent, boundary) {
    const state = this.stateOf(agent)
    if (typeof boundary.turn === 'number' && boundary.turn !== state.turn) {
      // A new turn is a fresh user intent: chains reset, but the session call
      // total keeps accumulating (it is deliberately whole-session).
      state.turn = boundary.turn
      state.stepCount = 0
      state.chainKey = null
      state.chainCount = 0
      state.failureKey = null
      state.failureCount = 0
      state.denials = 0
      state.turnTokens = 0
      state.tripped = null
    }
    if (typeof boundary.step === 'number') {
      state.step = boundary.step
      state.stepCount += 1
    }
    const config = this.config.breaker
    if (config.maxStepsPerTurn > 0 && state.stepCount > config.maxStepsPerTurn) {
      return this.trip(state, 'step-budget', `turn ${state.turn} reached ${state.stepCount} steps, over the configured cap of ${config.maxStepsPerTurn}`)
    }
    return null
  }

  /** Record a trip once and notify the owner hook. */
  trip(state, kind, reason) {
    const record = { kind, reason, count: state.calls ?? 0, at: Date.now() }
    if (state.tripped === null) {
      state.tripped = record
      this.trips.push(record)
      if (this.trips.length > 50) this.trips.splice(0, this.trips.length - 50)
      try {
        this.hooks.onTrip?.(record)
      } catch {
        // A status listener must never break the tool pipeline.
      }
    }
    return state.tripped ?? record
  }

  /** Whether a trip should block execution right now. */
  shouldHalt() {
    return this.active && this.config.breaker.mode === 'halt'
  }

  /** Compact status for the dashboard and the `aegis_status` tool. */
  status() {
    return {
      active: this.active,
      enabled: this.config.enabled,
      masterOverride: this.masterOverride,
      modules: { ...this.config.modules },
      breaker: { ...this.config.breaker },
      gate: { mode: this.config.gate.mode, denyRules: this.config.gate.deny.length, patternRules: this.config.gate.patterns.length, allowRules: this.config.gate.allow.length },
      trips: this.trips.slice(-10),
    }
  }
}
