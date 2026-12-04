import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

/**
 * Loads `client.js` the way the DSH shell does — through
 * `window.__ModuleLoader__.load(...)` with a `require` that only knows the
 * platform seeds. There is no browser here: the goal is to prove the bundle's
 * *shape* (one entry, one dock registration, one locale registration) and the
 * copy/result logic, not to render pixels.
 */
function loadBundle() {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let entry = null
  const windowStub = {
    __ModuleLoader__: {
      load(loaded) {
        entry = loaded
      },
    },
  }
  // The smallest React that lets the entry component run its hooks; elements
  // are opaque nulls because nothing here inspects the tree.
  const reactSeeds = {
    createElement: () => null,
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (initial) => ({ current: initial }),
  }
  const requireStub = (id) => {
    if (id === 'react') return reactSeeds
    throw new Error(`seed "${id}" is not available in this composition`)
  }
  // Free identifiers inside the bundle resolve to these parameters.
  const run = new Function('window', 'document', source)
  run(windowStub, undefined)
  assert.ok(entry !== null, 'the bundle must call window.__ModuleLoader__.load')
  assert.equal(entry.id, 'dsh-aegis')
  return { entry, requireStub }
}

function bundle() {
  const { entry, requireStub } = loadBundle()
  return entry.factory(requireStub)
}

/**
 * A client context double covering exactly the services the bundle touches.
 * `locale` is optional so the no-locale composition can be exercised too.
 */
function fakeClient({ locale, execute } = {}) {
  const registrations = []
  const dictionaryRegistrations = []
  const effects = []
  const injected = []
  const services = { locale }
  const ctx = {
    get: (key) => services[key],
    effect(factory, label) {
      const disposer = factory()
      effects.push({ label, disposer })
      return () => true
    },
    inject(deps, callback) {
      injected.push(deps)
      if (deps.every((dep) => services[dep] !== undefined)) callback()
      return () => true
    },
    slots: {
      inject(name, factory) {
        assert.equal(name, 'conversation.composer.dock')
        factory()
      },
      register(definition, component) {
        registrations.push({ definition, component })
      },
    },
    remote: { commands: { execute: execute ?? (async () => ({ ok: true, value: { result: { text: 'ok' } } })) } },
    registrations,
    dictionaryRegistrations,
    effects,
    injected,
  }
  return ctx
}

test('the client bundle exposes one dock registration with locale and inject faces', () => {
  const exports = bundle()
  assert.deepEqual(exports.inject, ['slots', 'remote', 'remote.commands'])

  const ctx = fakeClient()
  exports.apply(ctx)
  assert.equal(ctx.registrations.length, 1)
  const { definition, component } = ctx.registrations[0]
  assert.equal(definition.name, 'conversation.composer.dock')
  assert.equal(definition.id, 'aegis.master')
  assert.equal(definition.order, 900)
  assert.equal(definition.locale, 'aegis')
  assert.equal(typeof component, 'function')
})

test('the bundle registers its dictionaries through the locale service', () => {
  const exports = bundle()
  const registered = []
  const locale = {
    register(namespace, dictionaries) {
      registered.push({ namespace, dictionaries })
      return () => true
    },
  }
  const ctx = fakeClient({ locale })
  exports.apply(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].namespace, 'aegis')
  // Registration rides ctx.effect, so unloading the plugin removes the copy.
  assert.equal(ctx.effects.length, 1)
  assert.equal(typeof ctx.effects[0].disposer, 'function')
})

test('the bundle waits for a late locale service and skips it when absent', () => {
  const exports = bundle()
  const ctx = fakeClient()
  exports.apply(ctx)
  // No `locale` service yet: a deferred inject is registered, nothing throws.
  assert.deepEqual(ctx.injected, [['locale']])
  assert.equal(ctx.effects.length, 0)
})

test('English and Chinese dictionaries carry the same keys', () => {
  const { DICTIONARIES } = bundle().__test
  const en = Object.keys(DICTIONARIES.en).sort()
  const zh = Object.keys(DICTIONARIES.zh).sort()
  assert.deepEqual(zh, en)
})

test('copy falls back when the translate seat is missing or misses', () => {
  const { say } = bundle().__test
  assert.equal(say(undefined, 'toggle'), 'Toggle')
  assert.equal(say((key) => key, 'toggle'), 'Toggle')
  assert.equal(say(() => '切换', 'toggle'), '切换')
  assert.equal(say(() => { throw new Error('boom') }, 'toggle'), 'Toggle')
})

test('command results are reduced to text and tone', () => {
  const { readOutcome } = bundle().__test
  assert.deepEqual(readOutcome(undefined), { text: 'The command returned no result.', tone: 'error' })
  assert.deepEqual(readOutcome({ ok: false, error: { message: 'no session' } }), {
    text: 'The command returned no result. · no session',
    tone: 'error',
  })
  assert.deepEqual(readOutcome({ ok: true, value: { result: { kind: 'success', text: 'active' } } }), {
    text: 'active',
    tone: 'ok',
  })
  assert.deepEqual(readOutcome({ ok: true, value: { result: { kind: 'error', text: 'unknown' } } }), {
    text: 'unknown',
    tone: 'error',
  })
  // A resolved-but-empty payload is an error, never an empty panel.
  assert.deepEqual(readOutcome({ ok: true }), { text: 'The command returned no result.', tone: 'error' })
})

test('the sheet stays inside the dock flow: no fixed placement, no body mount', () => {
  const { STYLE } = bundle().__test
  assert.doesNotMatch(STYLE, /position:\s*fixed/)
  assert.doesNotMatch(STYLE, /z-index/)
  assert.match(STYLE, /\.aegis-dock\{display:flex/)
  assert.match(STYLE, /\.aegis-panel\{order:-1/)
  // Theme tokens only, each with a literal fallback.
  for (const token of ['--dsw-alias-border-l1', '--dsw-alias-card-fill', '--dsw-alias-label-primary', '--dsw-alias-state-error-primary']) {
    assert.match(STYLE, new RegExp(token.replace(/-/g, '\\-') + ',[^)]'))
  }
})

test('the bundle no longer appends anything to document', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /document\.head/)
  assert.doesNotMatch(source, /createPortal/)
  assert.doesNotMatch(source, /document\.body/)
})

test('the entry component renders without a translate seat or a session id', () => {
  const exports = bundle()
  const ctx = fakeClient()
  exports.apply(ctx)
  const { component } = ctx.registrations[0]
  // React is stubbed to return null, so this only proves no crash on first render
  // and on the hook calls the renderer makes.
  assert.doesNotThrow(() => component({}))
  assert.doesNotThrow(() => component({ sessionId: 'session-x', t: (key) => key }))
})

test('the entry component tolerates a missing remote command service', () => {
  const exports = bundle()
  const registrations = []
  const ctx = fakeClient()
  ctx.remote = undefined
  ctx.slots.register = (definition, component) => registrations.push({ definition, component })
  exports.apply(ctx)
  assert.equal(registrations.length, 1)
  assert.doesNotThrow(() => registrations[0].component({ sessionId: 's' }))
})
