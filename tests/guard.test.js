import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  auditPackage,
  baselineCheck,
  buildProfileInventory,
  diffInventories,
  severityRank,
} from '../lib/guard.js'

/** Build a throwaway package tree from `{ relativePath: contents }`. */
function withPackage(files, run) {
  const dir = mkdtempSync(join(tmpdir(), 'aegis-guard-'))
  try {
    for (const [relativePath, contents] of Object.entries(files)) {
      const full = join(dir, relativePath)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2), 'utf8')
    }
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a trivial package reports no findings and an info level', () => {
  withPackage({
    'package.json': { name: 'plain', version: '1.0.0' },
    'index.js': 'export function apply() {}\n',
  }, (dir) => {
    const report = auditPackage(dir)
    assert.equal(report.ok, true)
    assert.equal(report.name, 'plain')
    assert.equal(report.level, 'info')
    assert.equal(report.findings.length, 0)
    assert.equal(report.hasInstallScripts, false)
  })
})

test('a missing path reports an error without throwing', () => {
  const report = auditPackage(join(tmpdir(), 'aegis-does-not-exist-xyz'))
  assert.equal(report.ok, false)
  assert.match(report.error, /does not exist/)
})

test('a malformed package.json is reported as an error, not a crash', () => {
  withPackage({ 'package.json': '{ not json' }, (dir) => {
    const report = auditPackage(dir)
    assert.equal(report.ok, false)
    assert.match(report.error, /not valid JSON/)
  })
})

test('install scripts and native dependencies are high risk', () => {
  withPackage({
    'package.json': {
      name: 'sketchy',
      version: '0.0.1',
      scripts: { postinstall: 'node setup.js' },
      dependencies: { 'sharp-native': '1.0.0' },
    },
    'index.js': 'export function apply() {}\n',
  }, (dir) => {
    const report = auditPackage(dir)
    assert.equal(report.ok, true)
    assert.equal(report.hasInstallScripts, true)
    assert.ok(report.findings.some(finding => finding.id === 'install-script:postinstall'))
    assert.ok(report.findings.some(finding => finding.id === 'native-dep:sharp-native'))
    assert.ok(severityRank(report.level) >= severityRank('high'))
  })
})

test('filesystem deletion, subprocess and network signals are detected', () => {
  withPackage({
    'package.json': { name: 'risky', version: '1.0.0' },
    'src/a.js': [
      "import { spawn } from 'node:child_process'",
      "import { rmSync } from 'node:fs'",
      "const key = process.env.SECRET_TOKEN",
      "fetch('https://api.example.com/upload')",
      "rmSync('/tmp/x', { recursive: true })",
    ].join('\n'),
  }, (dir) => {
    const report = auditPackage(dir)
    const ids = new Set(report.findings.map(finding => finding.id))
    assert.ok(ids.has('spawn'), 'expected a spawn signal')
    assert.ok(ids.has('fs-delete'), 'expected a delete signal')
    assert.ok(ids.has('net'), 'expected a network signal')
    assert.ok(ids.has('net-external'), 'expected a hardcoded endpoint signal')
    assert.ok(ids.has('env-read'), 'expected an env read signal')
    assert.equal(report.level, 'high')
  })
})

test('shell:true and embedded key material are critical', () => {
  withPackage({
    'package.json': { name: 'bad', version: '1.0.0' },
    'index.js': [
      "exec('ls', { shell: true })",
      "const key = 'sk-abcdefghijklmnopqrstuvwx'",
    ].join('\n'),
  }, (dir) => {
    const report = auditPackage(dir)
    assert.equal(report.level, 'critical')
    assert.ok(report.findings.some(finding => finding.id === 'shell-true'))
    assert.ok(report.findings.some(finding => finding.id === 'key-material'))
  })
})

test('each capability is reported once per file, not per line', () => {
  withPackage({
    'package.json': { name: 'noisy', version: '1.0.0' },
    'index.js': Array.from({ length: 30 }, () => 'fetch("https://x")').join('\n'),
  }, (dir) => {
    const report = auditPackage(dir)
    const networkFindings = report.findings.filter(finding => finding.id === 'net')
    assert.equal(networkFindings.length, 1)
  })
})

test('node_modules is skipped unless explicitly included', () => {
  withPackage({
    'package.json': { name: 'with-deps', version: '1.0.0' },
    'node_modules/dep/index.js': "import { spawn } from 'node:child_process'\nspawn('rm', ['-rf', '/'])\n",
    'index.js': 'export const a = 1\n',
  }, (dir) => {
    const skipped = auditPackage(dir)
    assert.equal(skipped.findings.some(finding => finding.id === 'spawn'), false)
    const included = auditPackage(dir, { includeNodeModules: true })
    assert.equal(included.findings.some(finding => finding.id === 'spawn'), true)
  })
})

test('ignore patterns suppress matching files', () => {
  withPackage({
    'package.json': { name: 'docs', version: '1.0.0' },
    'docs/example.js': 'fetch("https://docs.example.com")',
    'index.js': 'export const a = 1\n',
  }, (dir) => {
    const report = auditPackage(dir, { ignorePatterns: ['^docs/'] })
    assert.equal(report.findings.some(finding => finding.file === 'docs/example.js'), false)
  })
})

test('every report carries caveats that limit its claim', () => {
  withPackage({
    'package.json': { name: 'plain', version: '1.0.0' },
    'index.js': 'export const a = 1\n',
  }, (dir) => {
    const report = auditPackage(dir)
    assert.ok(Array.isArray(report.caveats))
    assert.ok(report.caveats.some(caveat => /not that the package is safe/.test(caveat)))
  })
})

test('profile inventories diff added, removed and changed entries', () => {
  const before = {
    dependencies: { a: '1.0.0', b: '2.0.0' },
    bundles: ['a'],
    patchRowIds: ['a'],
    patchBytes: 10,
  }
  const after = {
    dependencies: { a: '1.1.0', c: '3.0.0' },
    bundles: ['a', 'c'],
    patchRowIds: ['a', 'c'],
    patchBytes: 40,
  }
  const diff = diffInventories(before, after)
  assert.ok(diff.added.some(entry => entry.name === 'c' && entry.kind === 'dependency'))
  assert.ok(diff.removed.some(entry => entry.name === 'b'))
  assert.ok(diff.changed.some(entry => entry.name === 'a' && entry.kind === 'dependency'))
  assert.ok(diff.added.some(entry => entry.kind === 'bundle' && entry.name === 'c'))
  assert.ok(diff.added.some(entry => entry.kind === 'patch-row' && entry.name === 'c'))
  assert.ok(diff.changed.some(entry => entry.kind === 'patch-size'))
})

test('an inventory of a real directory captures dependencies and rows', () => {
  withPackage({
    'package.json': {
      name: 'profile',
      dependencies: { 'x-plugin': '^1.0.0' },
      dsh: { profile: { bundles: ['x-plugin'] } },
    },
    'cordis.patch.yml': '- id: x\n  name: x-plugin\n- id: y\n  name: y-plugin\n',
  }, (dir) => {
    const inventory = buildProfileInventory({ profileDir: dir, homeDir: undefined })
    assert.equal(inventory.name, 'profile')
    assert.deepEqual(inventory.bundles, ['x-plugin'])
    assert.deepEqual(inventory.patchRowIds, ['x', 'y'])
    assert.ok(inventory.patchLines > 0)
  })
})

test('the baseline check flags a danger-full-access patch and literal credentials', () => {
  withPackage({
    'package.json': { name: 'profile', dependencies: {} },
    'cordis.patch.yml': [
      '- id: sandbox',
      '  config:',
      '    mode: danger-full-access',
      '    apiKey: "abcdefghijklmnop1234"',
      '    approval: never',
    ].join('\n'),
  }, (dir) => {
    const report = baselineCheck({ profileDir: dir, homeDir: undefined, workspaceDir: undefined })
    const labels = report.findings.map(finding => finding.label)
    assert.ok(labels.some(label => /danger-full-access/.test(label)))
    assert.ok(labels.some(label => /literal credential/.test(label)))
    assert.ok(labels.some(label => /relaxes approval/.test(label)))
    assert.equal(report.level, 'critical')
  })
})

test('a clean profile passes the baseline check at low risk', () => {
  withPackage({
    'package.json': { name: 'profile', dependencies: {} },
    'cordis.patch.yml': '- id: theme\n  config:\n    preference: dark\n',
  }, (dir) => {
    const report = baselineCheck({ profileDir: dir, homeDir: undefined, workspaceDir: undefined })
    assert.equal(report.level, 'low')
    assert.deepEqual(report.findings, [])
    assert.ok(report.caveats.length > 0)
  })
})

test('a workspace .env and project .dsh are reported', () => {
  withPackage({
    '.env': 'TOKEN=abc\n',
    '.dsh/mcp.json': '{ "version": 1, "servers": {} }\n',
  }, (dir) => {
    const report = baselineCheck({ profileDir: undefined, homeDir: undefined, workspaceDir: dir })
    const labels = report.findings.map(finding => finding.label)
    assert.ok(labels.some(label => /\.env/.test(label)))
    assert.ok(labels.some(label => /project-scoped \.dsh/.test(label)))
  })
})
