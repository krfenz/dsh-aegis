import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyzeDiff, isTestPath, parseUnifiedDiff, pathsMatch, renderDiffReport } from '../lib/diff.js'

const SAMPLE = [
  'diff --git a/src/loop.js b/src/loop.js',
  'index 1111111..2222222 100644',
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
  'diff --git a/package.json b/package.json',
  '--- a/package.json',
  '+++ b/package.json',
  '@@ -5,0 +5,1 @@',
  '+    "left-pad": "^1.3.0",',
  'diff --git a/src/config/credentials.json b/src/config/credentials.json',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/config/credentials.json',
  '@@ -0,0 +1 @@',
  '+{"token":"x"}',
  'diff --git a/old/helper.js b/old/helper.js',
  'deleted file mode 100644',
  '--- a/old/helper.js',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-export const help = 1',
].join('\n')

test('parseUnifiedDiff reads statuses, hunks and +/- lines', () => {
  const files = parseUnifiedDiff(SAMPLE)
  assert.equal(files.length, 5)
  const loop = files.find(file => file.path === 'src/loop.js')
  assert.equal(loop.status, 'modified')
  assert.deepEqual(loop.deletions, ['assert.equal(result.length, 3)'])
  assert.equal(loop.additions.length, 1)
  const credentials = files.find(file => file.path === 'src/config/credentials.json')
  assert.equal(credentials.status, 'added')
  const helper = files.find(file => file.oldPath === 'old/helper.js')
  assert.equal(helper.status, 'deleted')
})

test('isTestPath and pathsMatch recognise suites and absolute call paths', () => {
  assert.equal(isTestPath('tests/loop.test.js'), true)
  assert.equal(isTestPath('src/__tests__/x.js'), true)
  assert.equal(isTestPath('src/loop.js'), false)
  assert.equal(pathsMatch('src/loop.js', 'G:\\work\\src\\loop.js'), true)
  assert.equal(pathsMatch('src/loop.js', '/home/u/work/src/loop.js'), true)
  assert.equal(pathsMatch('src/loop.js', 'src/other.js'), false)
})

test('analyzeDiff flags removed checks, dependencies, sensitive paths and spread', () => {
  const analysis = analyzeDiff(SAMPLE, { boundaryThreshold: 3, largeChange: 500 })
  const ids = analysis.findings.map(finding => finding.id)
  assert.ok(ids.includes('test-deletion'), 'a removed assertion in a test file is a high finding')
  const testFinding = analysis.findings.find(finding => finding.id === 'test-deletion')
  assert.equal(testFinding.level, 'high')
  assert.ok(ids.includes('assertion-removed'), 'a removed assertion in source is a medium finding')
  assert.ok(ids.includes('dependencies-added'))
  const deps = analysis.findings.find(finding => finding.id === 'dependencies-added')
  assert.deepEqual(deps.evidence, ['left-pad: ^1.3.0'])
  assert.ok(ids.includes('sensitive-path'))
  assert.ok(ids.includes('boundary-spread'))
  assert.ok(ids.includes('files-removed'))
  assert.equal(analysis.stats.additions, 4)
  assert.equal(analysis.stats.deletions, 3)
})

test('analyzeDiff maps changed files to the tool calls that touched them', () => {
  const calls = [
    { name: 'write', turn: 1, step: 2, files: ['G:\\work\\src\\loop.js'], arguments: '{}' },
    { name: 'write', turn: 2, step: 5, files: ['/work/tests/loop.test.js'], arguments: '{}' },
  ]
  const analysis = analyzeDiff(SAMPLE, { calls })
  const loop = analysis.mapping.find(entry => entry.path === 'src/loop.js')
  assert.equal(loop.calls.length, 1)
  assert.equal(loop.calls[0].name, 'write')
  const tests = analysis.mapping.find(entry => entry.path === 'tests/loop.test.js')
  assert.equal(tests.calls.length, 1)
  assert.ok(analysis.unmapped.includes('package.json'))
  const unmapped = analysis.findings.find(finding => finding.id === 'unmapped-change')
  assert.ok(unmapped !== undefined)
  assert.equal(unmapped.level, 'medium')
})

test('analyzeDiff with no trail makes no unmapped claim', () => {
  const analysis = analyzeDiff(SAMPLE, {})
  assert.equal(analysis.unmapped.length, 0)
  assert.ok(!analysis.findings.some(finding => finding.id === 'unmapped-change'))
})

test('renderDiffReport states findings and the call mapping', () => {
  const analysis = analyzeDiff(SAMPLE, { calls: [{ name: 'write', turn: 1, step: 2, files: ['src/loop.js'] }] })
  const text = renderDiffReport(analysis, { source: 'inline diff', calls: [{ name: 'write', turn: 1, step: 2, files: ['src/loop.js'] }] })
  assert.match(text, /Diff audit — 5 file\(s\)/)
  assert.match(text, /HIGH\s+test-deletion/)
  assert.match(text, /file <-> tool call \(trail has 1 call\(s\)\)/)
  assert.match(text, /src\/loop\.js\s+->\s+#2 write/)
  assert.match(text, /no recorded call touched this file/)
})