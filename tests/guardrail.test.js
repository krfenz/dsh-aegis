import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  Guardrail,
  guardrailDefaults,
  resolveGuardrailConfig,
} from '../lib/guardrail.js'

/** A stand-in agent object: the guardrail keys per identity. */
function fakeAgent(name = 'agent-a') {
  return { id: name }
}

test('defaults keep the plugin inert-by-default for the breaker', () => {
  const config = resolveGuardrailConfig({})
  assert.equal(config.enabled, true)
  assert.equal(config.breaker.mode, 'off')
  assert.equal(config.gate.mode, 'audit')
  for (const key of ['guard', 'checkpoint', 'contextLens', 'evalBench']) {
    assert.equal(config.modules[key], true, `${key} should default on`)
  }
})

test('unknown values fall back to defaults instead of throwing', () => {
  const config = resolveGuardrailConfig({
    enabled: 'yes',
    breaker: { mode: 'nonsense', repeatThreshold: -4 },
    gate: { mode: 'destroy' },
    snapshot: { keep: 9999 },
  })
  assert.equal(config.enabled, true)
  assert.equal(config.breaker.mode, guardrailDefaults().breaker.mode)
  assert.equal(config.gate.mode, 'audit')
  assert.equal(config.snapshot.keep, 500)
  assert.ok(config.breaker.repeatThreshold >= 2)
})

test('master switch and module switch both gate activity', () => {
  const guardrail = new Guardrail(resolveGuardrailConfig({ enabled: false }))
  assert.equal(guardrail.active, false)
  assert.equal(guardrail.moduleActive('guard'), false)

  const on = new Guardrail(resolveGuardrailConfig({ modules: { guard: false } }))
  assert.equal(on.active, true)
  assert.equal(on.moduleActive('guard'), false)
  assert.equal(on.moduleActive('checkpoint'), true)

  on.setMasterPersonal(false)
  assert.equal(on.active, false)
})

test('a repeated identical call trips the loop breaker at the threshold', () => {
  const guardrail = new Guardrail(resolveGuardrailConfig({ breaker: { mode: 'halt', repeatThreshold: 3 } }))
  const agent = fakeAgent()
  const args = { file_path: 'a.txt', content: 'x' }
  assert.equal(guardrail.observeCall({ agent, toolName: 'write', args }).trip, null)
  assert.equal(guardrail.observeCall({ agent, toolName: 'write', args }).trip, null)
  const third = guardrail.observeCall({ agent, toolName: 'write', args })
  assert.equal(third.trip.kind, 'repeat')
  assert.match(third.trip.reason, /identical arguments/)
})

test('a different argument breaks the repeat chain', () => {
  const guardrail = new Guardrail(resolveGuardrailConfig({ breaker: { repeatThreshold: 2 } }))
  const agent = fakeAgent()
  guardrail.observeCall({ agent, toolName: 'read', args: { file_path: 'a' } })
  const second = guardrail.observeCall({ agent, toolName: 'read', args: { file_path: 'b' } })
  assert.equal(second.trip, null)
})

test('argument key order does not defeat loop detection', () => {
  const guardrail = new Guardrail(resolveGuardrailConfig({ breaker: { repeatThreshold: 2 } }))
  const agent = fakeAgent()
  guardrail.observeCall({ agent, toolName: 'read', args: { a: 1, b: 2 } })
  const second = guardrail.observeCall({ agent, toolName: 'read', args: { b: 2, a: 1 } })
  assert.equal(second.trip.kind, 'repeat')
})

test('repeated identical failures trip the failure breaker; a success resets it', () => {
  const guardrail = new Guardrail(resolveGuardrailConfig({ breaker: { failureThreshold: 2 } }))
  const agent = fakeAgent()
  guardrail.observeOutcome({ agent, toolName: 'pwsh', failed: true, errorCode: 'A', errorName: 'E' })
  const second = guardrail.observeOutcome({ agent, toolName: 'pwsh', failed: true, errorCode: 'A', errorName: 'E' })
  assert.equal(second.trip.kind, 'failure-loop')

  const other = fakeAgent('agent-b')
  guardrail.observeOutcome({ agent: other, toolName: 'pwsh', failed: true, errorCode: 'A' })
  guardrail.observeOutcome({ agent: other, toolName: 'pwsh', failed: false })
  assert.equal(guardrail.observeOutcome({ agent: other, toolName: 'pwsh', failed: true, errorCode: 'A' }).trip, null)
})

test('include/exclude patterns decide which tools are tracked', () => {
  const guardrail = new Guardrail(resolveGuardrailConfig({
    breaker: { repeatThreshold: 2, exclude: ['read*'], include: [] },
  }))
  const agent = fakeAgent()
  guardrail.observeCall({ agent, toolName: 'read', args: { file_path: 'a' } })
  assert.equal(guardrail.observeCall({ agent, toolName: 'read', args: { file_path: 'a' } }).trip, null)

  const included = new Guardrail(resolveGuardrailConfig({
    breaker: { repeatThreshold: 2, include: ['mcp__*'] },
  }))
  const other = fakeAgent('agent-c')
  included.observeCall({ agent: other, toolName: 'pwsh', args: {} })
  assert.equal(included.observeCall({ agent: other, toolName: 'pwsh', args: {} }).trip, null)
  included.observeCall({ agent: other, toolName: 'mcp__x__y', args: {} })
  assert.equal(included.observeCall({ agent: other, toolName: 'mcp__x__y', args: {} }).trip.kind, 'repeat')
})

test('the step budget is enforced per turn and reset by a new turn', () => {
  const guardrail = new Guardrail(resolveGuardrailConfig({ breaker: { maxStepsPerTurn: 2 } }))
  const agent = fakeAgent()
  guardrail.observeBoundary(agent, { turn: 1, step: 1 })
  assert.equal(guardrail.observeBoundary(agent, { turn: 1, step: 2 }), null)
  const tripped = guardrail.observeBoundary(agent, { turn: 1, step: 3 })
  assert.equal(tripped?.kind, 'step-budget')
  // A new turn clears the trip and restarts the count.
  assert.equal(guardrail.observeBoundary(agent, { turn: 2, step: 1 }), null)
})

test('the session call budget is enforced and zero disables it', () => {
  const disabled = new Guardrail(resolveGuardrailConfig({ breaker: { maxCallsPerSession: 0 } }))
  const agent = fakeAgent()
  for (let index = 0; index < 20; index++) {
    assert.equal(disabled.observeCall({ agent, toolName: `t${index}`, args: {} }).trip, null)
  }
  const capped = new Guardrail(resolveGuardrailConfig({ breaker: { maxCallsPerSession: 2 } }))
  const other = fakeAgent('agent-d')
  capped.observeCall({ agent: other, toolName: 'a', args: {} })
  capped.observeCall({ agent: other, toolName: 'b', args: {} })
  const third = capped.observeCall({ agent: other, toolName: 'c', args: {} })
  assert.equal(third.trip.kind, 'call-budget')
})

test('a denial storm trips once and stays tripped', () => {
  const guardrail = new Guardrail(resolveGuardrailConfig({ breaker: { denialThreshold: 2 } }))
  const agent = fakeAgent()
  assert.equal(guardrail.observeDenial(agent), null)
  assert.equal(guardrail.observeDenial(agent).kind, 'denial-storm')
  // Later denials keep reporting the same trip without recording another one.
  assert.equal(guardrail.observeDenial(agent).kind, 'denial-storm')
  assert.equal(guardrail.trips.filter(trip => trip.kind === 'denial-storm').length, 1)
  assert.equal(guardrail.activeTrip(agent).kind, 'denial-storm')
})

test('trips are recorded once and capped', () => {
  const guardrail = new Guardrail(resolveGuardrailConfig({ breaker: { repeatThreshold: 2, failureThreshold: 2 } }))
  const agent = fakeAgent()
  guardrail.observeCall({ agent, toolName: 'x', args: {} })
  guardrail.observeCall({ agent, toolName: 'x', args: {} })
  guardrail.observeCall({ agent, toolName: 'x', args: {} })
  assert.equal(guardrail.trips.length, 1)
  const status = guardrail.status()
  assert.equal(status.active, true)
  assert.equal(status.trips.length, 1)
})

test('resetAgent clears chains but keeps the session call total', () => {
  const guardrail = new Guardrail(resolveGuardrailConfig({ breaker: { repeatThreshold: 3 } }))
  const agent = fakeAgent()
  guardrail.observeCall({ agent, toolName: 'x', args: { a: 1 } })
  guardrail.observeCall({ agent, toolName: 'x', args: { a: 1 } })
  guardrail.resetAgent(agent)
  const calls = guardrail.stateOf(agent).calls
  assert.equal(calls, 2)
  assert.equal(guardrail.observeCall({ agent, toolName: 'x', args: { a: 1 } }).trip, null)
})

test('shouldHalt only bites in halt mode', () => {
  const warn = new Guardrail(resolveGuardrailConfig({ breaker: { mode: 'warn' } }))
  assert.equal(warn.shouldHalt(), false)
  const halt = new Guardrail(resolveGuardrailConfig({ breaker: { mode: 'halt' } }))
  assert.equal(halt.shouldHalt(), true)
  halt.setMasterPersonal(false)
  assert.equal(halt.shouldHalt(), false)
})

test('the trip hook cannot break the pipeline by throwing', () => {
  const guardrail = new Guardrail(
    resolveGuardrailConfig({ breaker: { repeatThreshold: 2 } }),
    { onTrip: () => { throw new Error('listener exploded') } },
  )
  const agent = fakeAgent()
  guardrail.observeCall({ agent, toolName: 'x', args: {} })
  const second = guardrail.observeCall({ agent, toolName: 'x', args: {} })
  assert.equal(second.trip.kind, 'repeat')
})

test('a missing agent object does not corrupt the guardrail', () => {
  const guardrail = new Guardrail(resolveGuardrailConfig({ breaker: { repeatThreshold: 2 } }))
  assert.equal(guardrail.observeCall({ agent: undefined, toolName: 'x', args: {} }).trip, null)
  assert.equal(guardrail.observeCall({ agent: undefined, toolName: 'x', args: {} }).trip, null)
})
