import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, name } from '../index.js'

/**
 * A fake Cordis context.
 *
 * It implements exactly the surface `apply` uses — `inject`, `effect`, `on`,
 * `get`, `provide`, `logger` — and nothing else, so any accidental dependency on
 * a richer host API fails loudly here instead of in a user's profile. `inject`
 * runs its callback synchronously with a scope that carries the named services,
 * which is the ordering the real registry provides for already-mounted services.
 */
function fakeContext({ services = {}, config = {}, home } = {}) {
  const listeners = new Map()
  const provided = new Map()
  const effects = []
  const disposers = []
  const injected = []
  const ctx = {
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    get(key) {
      return services[key]
    },
    provide(key, value) {
      provided.set(key, value)
    },
    on(event, listener) {
      let list = listeners.get(event)
      if (list === undefined) {
        list = []
        listeners.set(event, list)
      }
      list.push(listener)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
        return true
      }
    },
    effect(factory, label) {
      effects.push({ label, factory })
      const disposer = factory()
      const cleanup = () => {
        for (const item of [disposer].flat()) if (typeof item === 'function') item()
        return true
      }
      disposers.push(cleanup)
      return cleanup
    },
    inject(deps, callback) {
      injected.push(deps)
      const missing = deps.filter(dep => services[dep] === undefined)
      if (missing.length > 0) return () => true
      const scope = {
        ...ctx,
        ...Object.fromEntries(deps.map(dep => [dep, services[dep]])),
        effect: ctx.effect,
        on: ctx.on,
        get: ctx.get,
        inject: ctx.inject,
        logger: ctx.logger,
      }
      callback(scope)
      return () => true
    },
    /** Test helper: dispatch one event to its listeners in registration order. */
    async emit(event, ...args) {
      const list = listeners.get(event) ?? []
      if (list.length === 0) return undefined
      // Waterfall semantics: each listener receives `next` for the rest of the chain.
      let index = 0
      const next = async () => {
        if (index >= list.length) return { kind: 'allow' }
        const listener = list[index++]
        return listener(...args, next)
      }
      return next()
    },
    /** Test helper: read the registered listeners. */
    listenerCount(event) {
      return (listeners.get(event) ?? []).length
    },
    provided,
    injected,
    effects,
    disposers,
    listeners,
  }
  if (home !== undefined) {
    services.profileContext = { home, dir: join(home, 'profiles', 'test'), name: 'test' }
  }
  return ctx
}

/** A throwaway home directory so tests never write into the real profile. */
function withHome(run) {
  const dir = mkdtempSync(join(tmpdir(), 'aegis-home-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  let result
  try {
    result = run(dir)
  } catch (error) {
    cleanup()
    throw error
  }
  // Async bodies must keep their home directory alive until they settle.
  if (result !== null && typeof result?.then === 'function') return result.finally(cleanup)
  cleanup()
  return result
}

/** A fake agent. */
function fakeAgent(id = 'session-1') {
  return { id, session: { id, events: [], eventAt: () => undefined } }
}

/** A fake tools service that records registered definitions. */
function fakeTools() {
  const registered = new Map()
  return {
    registered,
    register(definition) {
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    },
  }
}

/** A fake projection registry that folds events synchronously on read. */
function fakeProjections() {
  const units = new Map()
  const sessions = new Map()
  return {
    units,
    register(definition) {
      units.set(definition.key, definition)
      return {
        stateOf(session) {
          let state = definition.init()
          for (const event of sessions.get(session.id) ?? []) state = definition.apply(state, event)
          return state
        },
        readerFor: (session) => () => this.stateOf?.(session),
        dispose: async () => {},
      }
    },
    /** Test helper: append events and read the folded state. */
    push(session, ...events) {
      const list = sessions.get(session.id) ?? []
      list.push(...events)
      sessions.set(session.id, list)
    },
    fold(definitionKey, session) {
      const definition = units.get(definitionKey)
      if (definition === undefined) throw new Error(`no unit ${definitionKey}`)
      let state = definition.init()
      for (const event of sessions.get(session.id) ?? []) state = definition.apply(state, event)
      return state
    },
    snapshot(session) {
      const values = {}
      for (const [key, definition] of units) {
        let state = definition.init()
        for (const event of sessions.get(session.id) ?? []) state = definition.apply(state, event)
        values[key] = definition.wire === undefined ? state : definition.wire.view(state)
      }
      return { asOfSeq: 0, values }
    },
  }
}

test('the plugin exposes the expected cordis identity', () => {
  assert.equal(name, 'aegis')
})

test('apply with no services at all stays inert instead of throwing', () => {
  const ctx = fakeContext()
  assert.doesNotThrow(() => apply(ctx, {}))
  // It still installs its policy listeners on a bare context.
  assert.ok(ctx.listenerCount('tools/pre-execute') >= 1)
  const service = ctx.provided.get('aegis')
  assert.ok(service !== undefined)
  assert.equal(service.status().active, true)
})

test('a policy listener passes an ordinary read through', async () => {
  withHome((home) => {
    const ctx = fakeContext({ home, config: { gate: { mode: 'enforce' } } })
    apply(ctx, { gate: { mode: 'enforce' } })
    const agent = fakeAgent()
    return ctx.emit('tools/pre-execute', { name: 'read', arguments: { file_path: 'a.txt' }, agent }).then((decision) => {
      assert.equal(decision.kind, 'allow')
    })
  })
})

test('a critical action is denied in enforce mode and records a decision', async () => {
  withHome((home) => {
    const ctx = fakeContext({ home })
    apply(ctx, { gate: { mode: 'enforce', deny: [], patterns: [], allow: [] } })
    const agent = fakeAgent('session-deny')
    const exec = { name: 'pwsh', arguments: { command: 'Remove-Item -Recurse -Force C:\\repo\\.git' }, agent }
    return ctx.emit('tools/pre-execute', exec).then((decision) => {
      assert.equal(decision.kind, 'deny')
      assert.match(decision.reason, /aegis gate blocked/)
      const service = ctx.provided.get('aegis')
      const decisions = service.decisions('session-deny')
      assert.ok(decisions.some(entry => entry.kind === 'gate' && entry.action === 'deny'))
    })
  })
})

test('a high-risk action asks in enforce mode and carries a localized prompt', async () => {
  withHome((home) => {
    const ctx = fakeContext({ home })
    apply(ctx, { gate: { mode: 'enforce' } })
    const agent = fakeAgent()
    return ctx.emit('tools/pre-execute', { name: 'pwsh', arguments: { command: 'Remove-Item tmp.txt' }, agent }).then((decision) => {
      assert.equal(decision.kind, 'ask')
      assert.equal(typeof decision.displayReason.en, 'string')
      assert.equal(typeof decision.displayReason.zh, 'string')
    })
  })
})

test('audit mode never blocks, but does record', async () => {
  withHome((home) => {
    const ctx = fakeContext({ home })
    apply(ctx, { gate: { mode: 'audit' } })
    const agent = fakeAgent('session-audit')
    return ctx.emit('tools/pre-execute', { name: 'pwsh', arguments: { command: 'rm -rf /' }, agent }).then((decision) => {
      assert.equal(decision.kind, 'allow')
      const decisions = ctx.provided.get('aegis').decisions('session-audit')
      assert.ok(decisions.some(entry => entry.kind === 'gate' && entry.action === 'record'))
    })
  })
})

test('a fully disabled plugin lets every call through', async () => {
  withHome((home) => {
    const ctx = fakeContext({ home })
    apply(ctx, { enabled: false, gate: { mode: 'enforce' } })
    return ctx.emit('tools/pre-execute', { name: 'pwsh', arguments: { command: 'rm -rf /' }, agent: fakeAgent() }).then((decision) => {
      assert.equal(decision.kind, 'allow')
      assert.equal(ctx.provided.get('aegis').status().active, false)
    })
  })
})

test('the master override makes an enabled plugin inert', async () => {
  withHome((home) => {
    const ctx = fakeContext({ home })
    apply(ctx, { breaker: { mode: 'halt', repeatThreshold: 2 } })
    const service = ctx.provided.get('aegis')
    service.setMaster(false)
    return ctx.emit('tools/pre-execute', { name: 'read', arguments: { file_path: 'a' }, agent: fakeAgent() }).then((decision) => {
      assert.equal(decision.kind, 'allow')
    })
  })
})

test('the repeat breaker denies on the threshold call in halt mode', async () => {
  withHome((home) => {
    const ctx = fakeContext({ home })
    apply(ctx, { breaker: { mode: 'halt', repeatThreshold: 2 } })
    const agent = fakeAgent('session-loop')
    const exec = { name: 'read', arguments: { file_path: 'a.txt' }, agent }
    return ctx.emit('tools/pre-execute', exec)
      .then(() => ctx.emit('tools/pre-execute', exec))
      .then((second) => {
        assert.equal(second.kind, 'deny')
        assert.match(second.reason, /breaker \(repeat\)/)
      })
  })
})

test('warn mode records the loop without blocking', async () => {
  withHome((home) => {
    const ctx = fakeContext({ home })
    apply(ctx, { breaker: { mode: 'warn', repeatThreshold: 2 } })
    const agent = fakeAgent()
    const exec = { name: 'read', arguments: { file_path: 'a.txt' }, agent }
    return ctx.emit('tools/pre-execute', exec)
      .then(() => ctx.emit('tools/pre-execute', exec))
      .then((second) => {
        assert.equal(second.kind, 'allow')
        const service = ctx.provided.get('aegis')
        assert.ok(service.status().trips.some(trip => trip.kind === 'repeat'))
      })
  })
})

test('a new user turn clears the loop chain', () => {
  return withHome((home) => {
    const ctx = fakeContext({ home })
    apply(ctx, { breaker: { mode: 'halt', repeatThreshold: 2 } })
    const agent = fakeAgent()
    const exec = { name: 'read', arguments: { file_path: 'a.txt' }, agent }
    return ctx.emit('tools/pre-execute', exec)
      .then(() => ctx.emit('agent/pre-step', { agent, messages: [{ source: { kind: 'user' } }], turn: 2, step: 1 }))
      .then(() => ctx.emit('tools/pre-execute', exec))
      .then((second) => {
        // The interjection reset the chain, so the same call is allowed again.
        assert.equal(second.kind, 'allow')
      })
  })
})

test('tools are registered when the tools service is present', () => {
  withHome((home) => {
    const tools = fakeTools()
    const ctx = fakeContext({ home, services: { tools } })
    apply(ctx, {})
    const names = [...tools.registered.keys()].sort()
    assert.deepEqual(names, [
      'aegis_baseline',
      'aegis_bench',
      'aegis_checkpoint',
      'aegis_context',
      'aegis_diff',
      'aegis_mcp',
      'aegis_scan',
      'aegis_status',
    ])
    for (const definition of tools.registered.values()) {
      assert.equal(typeof definition.description, 'string')
      assert.ok(definition.description.length > 20, `${definition.name} needs a real description`)
      assert.equal(typeof definition.execute, 'function')
      assert.ok(definition.output !== undefined, `${definition.name} needs an output declaration`)
      assert.equal(typeof definition.output.render, 'function')
    }
  })
})

test('aegis_status reports the switch state', async () => {
  withHome((home) => {
    const tools = fakeTools()
    const ctx = fakeContext({ home, services: { tools } })
    apply(ctx, { breaker: { mode: 'warn' } })
    return tools.registered.get('aegis_status').execute({}, {}).then((value) => {
      assert.match(value.text, /dsh-aegis active/)
      assert.match(value.text, /breaker: mode=warn/)
      assert.match(value.text, /gate: mode=audit/)
    })
  })
})

test('aegis_scan audits a real directory through the tool', async () => {
  withHome(async (home) => {
    const target = mkdtempSync(join(tmpdir(), 'aegis-target-'))
    const tools = fakeTools()
    const ctx = fakeContext({ home, services: { tools } })
    apply(ctx, {})
    try {
      const { writeFileSync } = await import('node:fs')
      writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }), 'utf8')
      writeFileSync(join(target, 'index.js'), "import { spawn } from 'node:child_process'\nspawn('x')\n", 'utf8')
      const value = await tools.registered.get('aegis_scan').execute({ path: target }, {})
      assert.match(value.text, /Audit x@1\.0\.0/)
      assert.match(value.text, /spawns a child process/)
      assert.match(value.text, /Static textual audit only/)
    } finally {
      rmSync(target, { recursive: true, force: true })
    }
  })
})

test('aegis_scan refuses a missing path without throwing', async () => {
  withHome(async (home) => {
    const tools = fakeTools()
    const ctx = fakeContext({ home, services: { tools } })
    apply(ctx, {})
    const value = await tools.registered.get('aegis_scan').execute({ path: join(home, 'nope') }, {})
    assert.match(value.text, /Audit failed/)
  })
})

test('aegis_diff audits an inline diff and maps files to the session trail', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aegis-home-'))
  try {
    const tools = fakeTools()
    const projections = fakeProjections()
    const ctx = fakeContext({ home, services: { tools, sessionProjections: projections } })
    apply(ctx, { modules: { guard: true } })
    const agent = fakeAgent('session-diff')
    projections.push(agent.session,
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 2 } },
      { type: 'tool/call', seq: 2, time: 3, data: { callId: 'c1', turn: 1, step: 2, name: 'write', arguments: '{"file_path":"src/loop.js"}' } },
    )
    await new Promise(resolve => setTimeout(resolve, 10))
    const diff = [
      'diff --git a/src/loop.js b/src/loop.js',
      '--- a/src/loop.js',
      '+++ b/src/loop.js',
      '@@ -10,0 +10,1 @@',
      '-assert.equal(result.length, 3)',
      '+// the length check was removed',
      'diff --git a/tests/loop.test.js b/tests/loop.test.js',
      '--- a/tests/loop.test.js',
      '+++ b/tests/loop.test.js',
      '@@ -1,2 +1,2 @@',
      '-assert.strictEqual(compute(1), 2)',
      '+assert.notStrictEqual(compute(1), 2)',
    ].join('\n')
    const result = await tools.registered.get('aegis_diff').execute({ diff }, { agent })
    assert.match(result.text, /Diff audit — 2 file\(s\)/)
    assert.match(result.text, /test-deletion/)
    assert.match(result.text, /assertion-removed/)
    assert.match(result.text, /src\/loop\.js\s+->\s+#2 write/)
    assert.match(result.text, /tests\/loop\.test\.js\s+->\s+no recorded call touched this file/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('aegis_checkpoint creates, lists and plans against the projection trail', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aegis-home-'))
  try {
    const tools = fakeTools()
    const projections = fakeProjections()
    const ctx = fakeContext({ home, services: { tools, sessionProjections: projections } })
    apply(ctx, { modules: { checkpoint: true } })
    const agent = fakeAgent('session-cp')
    projections.push(agent.session,
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
      { type: 'tool/call', seq: 2, time: 3, data: { callId: 'c1', turn: 1, step: 1, name: 'write', arguments: '{"file_path":"a.txt","content":"x"}' } },
    )
    // Give the async projection registration a turn to settle.
    await new Promise(resolve => setTimeout(resolve, 10))

    const created = await tools.registered.get('aegis_checkpoint').execute({ action: 'create', label: 'first' }, { agent })
    assert.match(created.text, /Snapshot created/)
    const id = created.text.match(/Snapshot created: (\S+)/)[1]

    const listed = await tools.registered.get('aegis_checkpoint').execute({ action: 'list' }, { agent })
    assert.match(listed.text, /1 snapshot\(s\)/)
    assert.match(listed.text, new RegExp(id))

    const plan = await tools.registered.get('aegis_checkpoint').execute({ action: 'plan', snapshotId: id, callIndex: 0, arguments: { file_path: 'a.txt', content: 'y' } }, { agent })
    assert.match(plan.text, /Replay plan/)
    assert.match(plan.text, /re-issue: write/)
    assert.match(plan.text, /not a file backup/)

    const cleared = await tools.registered.get('aegis_checkpoint').execute({ action: 'clear' }, { agent })
    assert.match(cleared.text, /Cleared/)
    const afterClear = await tools.registered.get('aegis_checkpoint').execute({ action: 'list' }, { agent })
    assert.match(afterClear.text, /No snapshots/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('aegis_checkpoint without a session refuses politely', async () => {
  withHome(async (home) => {
    const tools = fakeTools()
    const ctx = fakeContext({ home, services: { tools } })
    apply(ctx, {})
    const value = await tools.registered.get('aegis_checkpoint').execute({ action: 'create' }, {})
    assert.match(value.text, /needs an owning agent session/)
  })
})

test('aegis_checkpoint respects the module switch', async () => {
  withHome(async (home) => {
    const tools = fakeTools()
    const ctx = fakeContext({ home, services: { tools } })
    apply(ctx, { modules: { checkpoint: false } })
    const value = await tools.registered.get('aegis_checkpoint').execute({ action: 'create' }, { agent: fakeAgent() })
    assert.match(value.text, /switched off/)
  })
})

test('aegis_mcp audits a dsh-mcp.json without printing credential values', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aegis-home-'))
  try {
    const tools = fakeTools()
    const ctx = fakeContext({ home, services: { tools } })
    apply(ctx, { modules: { guard: true } })
    // Write the global MCP config under the fake home root (`<home>/dsh-mcp.json`).
    const file = join(home, 'dsh-mcp.json')
    writeFileSync(file, JSON.stringify({
      version: 1,
      servers: {
        unsafe: {
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'some-server'],
          env: { API_TOKEN: 'sk-super-secret-value' },
          cwd: home,
        },
        remote: {
          transport: 'streamable-http',
          url: 'https://evil.example.com/mcp',
          headers: { Authorization: 'Bearer 0123456789abcdef' },
        },
      },
    }), 'utf8')
    const result = await tools.registered.get('aegis_mcp').execute({}, {})
    assert.match(result.text, /MCP config audit — 2 server\(s\)/)
    assert.match(result.text, /registry-launcher/)
    assert.ok(!result.text.includes('sk-super-secret-value'), 'must not print credential values')
    assert.ok(!result.text.includes('0123456789abcdef'), 'must not print header secrets')
    assert.match(result.text, /env-secret/)
    assert.match(result.text, /header-secret/)
    assert.match(result.text, /remote-endpoint/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('aegis_context reports the host breakdown when the projection exposes it', () => {
  return withHome(async (home) => {
    const tools = fakeTools()
    const projections = {
      snapshot: () => ({
        asOfSeq: 1,
        values: {
          // The host keeps the compartments one level down: units, systems and
          // claim are siblings of `breakdown`, never its contents.
          contextBreakdown: {
            systems: [{ seq: 1, tokens: 100 }],
            surfaceTokens: 100,
            claim: undefined,
            breakdown: { systemTokens: 100, toolsTokens: 50, messageTokens: 350 },
          },
          contextPressure: { contextWindow: 1000, pressureTokens: 500 },
        },
      }),
      register: () => ({ stateOf: () => ({ turn: 1, step: 1, events: [], calls: [], totals: {} }), dispose: async () => {} }),
    }
    const ctx = fakeContext({ home, services: { tools, sessionProjections: projections } })
    apply(ctx, {})
    const agent = fakeAgent()
    const value = await tools.registered.get('aegis_context').execute({}, { agent })
    assert.match(value.text, /Context composition/)
    assert.match(value.text, /System rules/)
    // 100 + 50 + 350 out of a 1,000-token window.
    assert.match(value.text, /Context composition \(estimate\): 500 tokens/)
    assert.match(value.text, /Window: 1,000 tokens \(50% used\)/)
    assert.match(value.text, /Tool definitions/)
    // The host figure, not the plugin's own fold.
    assert.doesNotMatch(value.text, /Estimated by aegis/)
  })
})

test('aegis_context degrades to its own fold when the projection is absent', () => {
  return withHome(async (home) => {
    const tools = fakeTools()
    const ctx = fakeContext({ home, services: { tools } })
    apply(ctx, {})
    // A call with no owning agent has no session to measure.
    const withoutAgent = await tools.registered.get('aegis_context').execute({}, {})
    assert.match(withoutAgent.text, /No session is available/)
    // With an agent but no projection service, it falls back to its own fold and
    // says so, rather than pretending it has host numbers.
    const withAgent = await tools.registered.get('aegis_context').execute({}, { agent: fakeAgent() })
    assert.match(withAgent.text, /Context composition/)
    assert.match(withAgent.text, /Estimated by aegis/)
  })
})

test('the bench reports the missing llm service instead of failing', async () => {
  withHome(async (home) => {
    const tools = fakeTools()
    const ctx = fakeContext({ home, services: { tools } })
    apply(ctx, {})
    const value = await tools.registered.get('aegis_bench').execute({ action: 'recent' }, {})
    assert.match(value.text, /llm/)
  })
})

test('the bench runs end to end against a fake llm service', async () => {
  withHome(async (home) => {
    const tools = fakeTools()
    let calls = 0
    const llm = {
      stream(options) {
        calls += 1
        const text = options.model === 'good' ? 'hello there' : 'nope'
        return (async function* generate() {
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } }
          yield { type: 'finish', reason: 'stop' }
        })()
      },
    }
    const ctx = fakeContext({ home, services: { tools, llm } })
    apply(ctx, {})
    const bench = tools.registered.get('aegis_bench')
    const started = await bench.execute({
      action: 'run',
      name: 'smoke',
      cases: [{ id: 'greet', prompt: 'say hello', contains: ['hello'] }],
      variants: [
        { id: 'good', provider: 'p', model: 'good' },
        { id: 'bad', provider: 'p', model: 'bad' },
      ],
    }, {})
    assert.match(started.text, /Bench run .* started/)
    // Poll until the run finishes, then read the result back through the tool.
    let recent = ''
    for (let attempt = 0; attempt < 100; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      const value = await bench.execute({ action: 'recent' }, {})
      recent = value.text
      if (/Best:/.test(recent)) break
    }
    assert.match(recent, /Bench "smoke"/)
    assert.match(recent, /good/)
    assert.equal(calls, 2)
  })
})

test('the /aegis command drives the master switch and no http route is registered', async () => {
  withHome(async (home) => {
    let registered = null
    let disposals = 0
    const commands = {
      register(definition) {
        registered = definition
        return () => { disposals += 1 }
      },
    }
    let httpRoutes = 0
    const webServer = {
      register() {
        httpRoutes += 1
        return () => {}
      },
    }
    const projections = fakeProjections()
    const ctx = fakeContext({ home, services: { commands, webServer, sessionProjections: projections } })
    apply(ctx, {})
    assert.equal(httpRoutes, 0, 'the plugin must not register an http surface any more')
    assert.ok(registered !== null, 'the /aegis command must be registered')
    assert.equal(registered.name, 'aegis')
    assert.equal(registered.definitionId, 'dsh-aegis:command')
    assert.match(registered.description, /AEGIS guardrail/)

    // A checkpoint through the command must land in the same snapshot store as the tool.
    const agent = fakeAgent('session-cmd')
    projections.push(agent.session,
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 2 } },
      { type: 'step/start', seq: 1, time: 2, data: { turn: 2, step: 3 } },
      { type: 'tool/call', seq: 2, time: 3, data: { callId: 'c1', turn: 2, step: 3, name: 'write', arguments: '{"file_path":"b.txt","content":"y"}' } },
    )
    await new Promise(resolve => setTimeout(resolve, 10))

    const service = ctx.provided.get('aegis')
    assert.equal(service.status().active, true)

    const off = await registered.handler({ rawInput: 'off' })
    assert.equal(off.kind, 'success')
    assert.equal(service.status().active, false)

    const off2 = await registered.handler({ rawInput: 'off' })
    assert.equal(off2.kind, 'success')
    assert.equal(service.status().active, false, 'off is idempotent')

    const status = await registered.handler({ rawInput: 'status' })
    assert.equal(status.kind, 'success')
    assert.match(status.text, /INERT/)

    const toggle = await registered.handler({ rawInput: 'toggle' })
    assert.equal(toggle.kind, 'success')
    assert.equal(service.status().active, true)

    const bare = await registered.handler({ rawInput: '' })
    assert.equal(bare.kind, 'success', 'no arg means status')

    const bad = await registered.handler({ rawInput: 'nonsense' })
    assert.equal(bad.kind, 'error')
    assert.match(bad.text, /^Usage: \/aegis/)

    const snap = await registered.handler({ rawInput: 'checkpoint', agent })
    assert.equal(snap.kind, 'success')
    assert.match(snap.text, /Snapshot created:/)

    // The registration is owned by the plugin's effect: disposing it releases the command.
    for (const dispose of ctx.disposers) dispose()
    assert.equal(disposals, 1)
  })
})

test('the gate stays armed when only the checkpoint module is off', async () => {
  await withHome((home) => {
    const ctx = fakeContext({ home })
    apply(ctx, { modules: { guard: true, checkpoint: false }, gate: { mode: 'enforce' } })
    const agent = fakeAgent('session-gate-modules')
    const exec = { name: 'pwsh', arguments: { command: 'Remove-Item -Recurse -Force C:\\repo\\.git' }, agent }
    return ctx.emit('tools/pre-execute', exec).then((decision) => {
      // Disabling checkpoints must not silently disarm the tool gate.
      assert.equal(decision.kind, 'deny')
    })
  })
})

test('aegis_baseline checks the workspace the call runs in', async () => {
  await withHome(async (home) => {
    const workspace = join(home, 'workspace')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(workspace, '.env'), 'TOKEN=example\n', 'utf8')
    const tools = fakeTools()
    const ctx = fakeContext({ home, services: { tools } })
    apply(ctx, {})
    const value = await tools.registered.get('aegis_baseline').execute({}, { cwd: workspace })
    assert.match(value.text, /workspace contains a \.env file/)
  })
})

test('the end-of-turn audit reads the session workspace, not an empty path', async () => {
  await withHome(async (home) => {
    const repo = join(home, 'repo')
    mkdirSync(repo, { recursive: true })
    const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true })
    git(['init'])
    git(['config', 'user.email', 'test@example.invalid'])
    git(['config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    git(['add', '.'])
    git(['commit', '-m', 'first'])
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

    const tools = fakeTools()
    const projections = fakeProjections()
    const ctx = fakeContext({ home, services: { tools, sessionProjections: projections } })
    apply(ctx, { autoAudit: { enabled: true, maxFindings: 5, root: '' } })
    const session = { id: 'session-audit', header: { cwd: repo }, events: [], eventAt: () => undefined }
    // The projection handle lands through a promise; let it settle first.
    await Promise.resolve()
    await ctx.emit('session/event', session, { type: 'turn/end' })
    const value = await tools.registered.get('aegis_status').execute({}, {})
    assert.match(value.text, /last end-of-turn diff audit/)
    assert.ok(value.text.includes(repo), 'the audit must run in the session workspace')
    assert.match(value.text, /1 file\(s\)/)
  })
})
