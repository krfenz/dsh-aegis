import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  advise,
  estimateMessage,
  estimateText,
  foldEvents,
  formatReport,
  pressureLine,
} from '../lib/context-lens.js'

test('text pricing is monotonic and CJK-aware', () => {
  assert.equal(estimateText(''), 0)
  assert.ok(estimateText('abcd') >= 1)
  // Eight ASCII characters and eight CJK characters: CJK must cost more,
  // because counting wide glyphs at the ASCII rate is the classic undercount.
  assert.ok(estimateText('中文字符中文字符') > estimateText('abcdefgh'))
})

test('a message with more content costs more', () => {
  const small = estimateMessage({ role: 'user', content: [{ type: 'text', text: 'hi' }] })
  const large = estimateMessage({ role: 'user', content: [{ type: 'text', text: 'hi'.repeat(500) }] })
  assert.ok(large > small)
  assert.ok(small > 0)
})

test('the fold separates system, conversation, tool schemas and tool output', () => {
  const report = foldEvents([
    { type: 'system/message', seq: 0, data: { role: 'system', content: [{ type: 'text', text: 'You are a careful agent.' }] } },
    { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: 'do the thing' }] } },
    { type: 'assistant/message', seq: 2, data: { role: 'assistant', content: [{ type: 'text', text: 'working on it' }] } },
    { type: 'tool/call', seq: 3, data: { name: 'read', arguments: '{"file_path":"a.txt"}' } },
    { type: 'tool/result', seq: 4, data: { message: { content: [{ type: 'text', text: 'file body '.repeat(200) }] } } },
    { type: 'request/header', seq: 5, data: { header: { tools: [{ name: 'read' }, { name: 'write' }] } } },
  ])
  assert.ok(report.systemTokens > 0)
  assert.ok(report.userTokens > 0)
  assert.ok(report.assistantTokens > 0)
  assert.ok(report.toolTokens > 0)
  assert.ok(report.toolSchemaTokens > 0)
  assert.equal(report.buckets.length, 4)
  const sum = report.buckets.reduce((total, bucket) => total + bucket.tokens, 0)
  assert.equal(sum, report.total)
  for (const bucket of report.buckets) {
    assert.ok(bucket.share >= 0 && bucket.share <= 1)
  }
})

test('the fold ignores unknown event types without pricing them', () => {
  const report = foldEvents([
    { type: 'turn/start', seq: 0, data: {} },
    { type: 'session/end-seed', seq: 1, data: {} },
    { type: 'user/message', seq: 2, data: { role: 'user', content: [{ type: 'text', text: 'x' }] } },
  ])
  assert.equal(report.byType.some(row => row.type === 'turn/start'), false)
  assert.ok(report.total > 0)
})

test('an empty session folds to zero without dividing by zero', () => {
  const report = foldEvents([])
  assert.equal(report.total, 0)
  for (const bucket of report.buckets) assert.equal(bucket.share, 0)
  assert.deepEqual(report.heaviest, [])
})

test('the heaviest list is sorted and bounded', () => {
  const events = []
  for (let index = 0; index < 40; index++) {
    events.push({
      type: 'user/message',
      seq: index,
      data: { role: 'user', content: [{ type: 'text', text: 'x'.repeat(index * 100) }] },
    })
  }
  const report = foldEvents(events)
  assert.equal(report.heaviest.length, 12)
  for (let index = 1; index < report.heaviest.length; index++) {
    assert.ok(report.heaviest[index - 1].tokens >= report.heaviest[index].tokens)
  }
})

test('advice warns when the measured pressure crosses the window ratio', () => {
  const report = foldEvents([
    { type: 'user/message', seq: 0, data: { role: 'user', content: [{ type: 'text', text: 'x'.repeat(40000) }] } },
  ])
  const advice = advise(report, { contextWindow: report.total, warnRatio: 0.72 })
  assert.ok(advice.some(item => /% of the/.test(item.action)))
})

test('advice calls out dominant tool output with a concrete remedy', () => {
  const report = foldEvents([
    { type: 'tool/result', seq: 0, data: { message: { content: [{ type: 'text', text: 'y'.repeat(40000) }] } } },
    { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: 'go' }] } },
  ])
  const advice = advise(report, {})
  const toolAdvice = advice.find(item => /Tool output is/.test(item.action))
  assert.ok(toolAdvice !== undefined)
  assert.equal(toolAdvice.who, 'agent')
  assert.ok(toolAdvice.saving > 0)
  assert.match(toolAdvice.action, /offset\/limit|grep/)
})

test('advice is sorted by estimated saving', () => {
  const report = foldEvents([
    { type: 'tool/result', seq: 0, data: { message: { content: [{ type: 'text', text: 'y'.repeat(40000) }] } } },
    { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: 'x'.repeat(40000) }] } },
    { type: 'request/header', seq: 2, data: { header: { tools: Array.from({ length: 60 }, (_, index) => ({ name: `tool-${index}`, description: 'x'.repeat(200) })) } } },
  ])
  const advice = advise(report, { contextWindow: report.total * 2 })
  for (let index = 1; index < advice.length; index++) {
    assert.ok(advice[index - 1].saving >= advice[index].saving)
  }
})

test('a rendered report names every bucket and states the caveat', () => {
  const report = foldEvents([
    { type: 'system/message', seq: 0, data: { role: 'system', content: [{ type: 'text', text: 'rules' }] } },
    { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
  ])
  const text = formatReport(report, { contextWindow: 100000 })
  assert.match(text, /Context composition/)
  assert.match(text, /System rules/)
  assert.match(text, /Conversation/)
  assert.match(text, /Heuristic estimate/)
  assert.match(text, /% used/)
})

test('the pressure line reports the source of the number', () => {
  assert.match(pressureLine({ measured: 1200, window: 10000, source: 'host' }), /measured by tokenMeter/)
  assert.match(pressureLine({ measured: 1200, window: 0, source: 'aegis' }), /estimated by aegis/)
})

test('hostile event data never throws', () => {
  assert.doesNotThrow(() => foldEvents([null, undefined, {}, { type: 'tool/result', data: {} }]))
  assert.doesNotThrow(() => estimateMessage(null))
  assert.doesNotThrow(() => estimateText(undefined))
  const report = foldEvents([{ type: 'tool/result', seq: 0, data: { message: { content: 'not-an-array' } } }])
  assert.ok(report.total >= 0)
})
