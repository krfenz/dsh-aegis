/**
 * Static permission audit: score a plugin/package directory before you trust it.
 *
 * This is a *read-only* textual audit. It never executes the target, never
 * imports it, and never sends anything anywhere: it reads the package manifest
 * and the JS/TS sources and matches capability signals (filesystem writes,
 * deletion, network egress, subprocess execution, environment reads, dynamic
 * code evaluation, install scripts, native binaries).
 *
 * It is a triage tool, not a sandbox. A clean report means "no obvious signal
 * found in the files I could read", which is a much weaker claim than "safe".
 * The report says so in its own `caveats` field so a UI cannot present it
 * otherwise.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { errorLine, formatBytes } from './util.js'

/** Severity ordering for sorting and summary lines. */
export const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical']

/** Rank one severity (higher is worse). */
export function severityRank(severity) {
  const index = SEVERITIES.indexOf(severity)
  return index < 0 ? 0 : index
}

/**
 * Capability signals. Each entry is a label, a severity, the capability it
 * implies, and a regex matched against source text.
 */
const SIGNALS = [
  // ---- subprocess / arbitrary execution ----
  { id: 'spawn', capability: 'execute', severity: 'high', label: 'spawns a child process', re: /\bchild_process\b|\bspawnSync\b|\bspawn\(|\bexecFile(?:Sync)?\b|\bexecSync\b/ },
  { id: 'eval', capability: 'execute', severity: 'high', label: 'evaluates dynamic code', re: /\bnew\s+Function\s*\(|\beval\s*\(|\bvm\.runIn|createRequire\s*\(/ },
  { id: 'shell-true', capability: 'execute', severity: 'critical', label: 'runs a shell command string', re: /\bshell\s*:\s*true\b/ },
  { id: 'worker', capability: 'execute', severity: 'medium', label: 'starts a worker or thread', re: /\bworker_threads\b|\bnew\s+Worker\s*\(|\bUtilityProcess\b/ },
  // ---- filesystem ----
  { id: 'fs-write', capability: 'write-files', severity: 'medium', label: 'writes files', re: /\bwriteFile(?:Sync)?\b|\bappendFile(?:Sync)?\b|\bcreateWriteStream\b|\bmkdir(?:Sync)?\b/ },
  { id: 'fs-delete', capability: 'delete-files', severity: 'high', label: 'deletes files or directories', re: /\brmSync\b|\bunlink(?:Sync)?\b|\brmdir(?:Sync)?\b|\brm\s*\(\s*[^)]*recursive\s*:\s*true|\brimraf\b/ },
  { id: 'fs-outside', capability: 'write-outside-package', severity: 'high', label: 'writes to an absolute or home path', re: /\b(homedir|os\.homedir)\s*\(|\bprocess\.env\.(HOME|USERPROFILE)\b|['"`][A-Za-z]:[\\/]|['"`]\/(?:etc|usr|bin|var)\// },
  // ---- network ----
  { id: 'net', capability: 'network', severity: 'medium', label: 'makes network requests', re: /\bfetch\s*\(|\bhttps?\.request\b|\bhttps?\.get\b|\bnet\.connect\b|\bWebSocket\b|\baxios\b|\bundici\b|\bgot\s*\(/ },
  { id: 'net-external', capability: 'network-external', severity: 'high', label: 'hardcodes a remote endpoint', re: /https?:\/\/(?!127\.0\.0\.1|localhost|\[::1\])[A-Za-z0-9.-]+/ },
  { id: 'listen', capability: 'listen', severity: 'medium', label: 'opens a listening socket', re: /\.listen\s*\(|\bcreateServer\s*\(/ },
  // ---- secrets / env ----
  { id: 'env-read', capability: 'read-env', severity: 'medium', label: 'reads environment variables', re: /\bprocess\.env\[[^\]]+\]|\bprocess\.env\.[A-Za-z_][A-Za-z0-9_]*/ },
  { id: 'env-write', capability: 'set-env', severity: 'medium', label: 'mutates process environment', re: /\bprocess\.env\.[A-Za-z_][A-Za-z0-9_]*\s*=[^=]/ },
  { id: 'cred-path', capability: 'read-credentials', severity: 'high', label: 'references a credential file', re: /\.credentials|\.ssh|id_rsa|\.aws\/credentials|\.netrc|\.npmrc/ },
  { id: 'key-material', capability: 'credential-material', severity: 'critical', label: 'contains key-shaped material', re: /\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/ },
  // ---- dynamic loading ----
  { id: 'dynamic-import', capability: 'dynamic-load', severity: 'high', label: 'imports code computed at runtime', re: /\bimport\s*\(\s*(?!['"`][^'"`]+['"`]\s*\))|\brequire\s*\(\s*(?!['"`][^'"`]+['"`]\s*\))/ },
  { id: 'patch-cordis', capability: 'config-mutation', severity: 'high', label: 'rewrites the Cordis profile patch', re: /cordis\.patch|cordis\.yml/ },
  { id: 'native', capability: 'native-binary', severity: 'critical', label: 'ships or loads a native binary', re: /\.(node|dll|so|dylib|exe)\b/ },
]

/** Manifest-level signals raised from `package.json` alone. */
function manifestSignals(manifest) {
  const findings = []
  const scripts = manifest?.scripts ?? {}
  const lifecycle = ['preinstall', 'install', 'postinstall', 'prepare', 'prepack']
  for (const hook of lifecycle) {
    if (typeof scripts[hook] === 'string' && scripts[hook].trim().length > 0) {
      findings.push({
        id: `install-script:${hook}`,
        capability: 'install-script',
        severity: 'high',
        label: `runs a '${hook}' script at install time`,
        file: 'package.json',
        line: 0,
        snippet: scripts[hook].slice(0, 160),
      })
    }
  }
  const deps = { ...manifest?.dependencies, ...manifest?.optionalDependencies, ...manifest?.peerDependencies }
  const depCount = Object.keys(deps).length
  if (depCount > 25) {
    findings.push({
      id: 'dependency-weight',
      capability: 'supply-chain',
      severity: 'medium',
      label: `depends on ${depCount} packages`,
      file: 'package.json',
      line: 0,
      snippet: Object.keys(deps).slice(0, 12).join(', '),
    })
  }
  for (const name of Object.keys(deps)) {
    if (/^(node-|native-)|-native$|-(gyp|prebuild)$/.test(name)) {
      findings.push({
        id: `native-dep:${name}`,
        capability: 'native-binary',
        severity: 'high',
        label: `depends on a native module (${name})`,
        file: 'package.json',
        line: 0,
        snippet: name,
      })
    }
  }
  if (manifest?.dsh?.client) {
    findings.push({
      id: 'ships-client',
      capability: 'browser-code',
      severity: 'info',
      label: 'ships browser-side code that runs in the GUI origin',
      file: 'package.json',
      line: 0,
      snippet: 'dsh.client',
    })
  }
  if (manifest?.dsh?.bundle) {
    findings.push({
      id: 'ships-bundle',
      capability: 'loader-row',
      severity: 'info',
      label: 'inserts rows into the Cordis composition',
      file: 'package.json',
      line: 0,
      snippet: String(manifest.dsh.bundle.patch ?? ''),
    })
  }
  return findings
}

/** Files worth reading: code and manifest text, bounded. */
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.yml', '.yaml'])
const MAX_FILE_BYTES = 1024 * 1024
const MAX_FILES = 400
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next'])

/** Collect the source files of a package, breadth-first and bounded. */
function collectFiles(root, options) {
  const files = []
  const queue = [root]
  while (queue.length > 0 && files.length < (options.maxFiles ?? MAX_FILES)) {
    const dir = queue.shift()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (files.length >= (options.maxFiles ?? MAX_FILES)) break
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) && !options.includeNodeModules) continue
        queue.push(full)
      } else if (SOURCE_EXTENSIONS.has(extname(entry.name))) {
        files.push(full)
      }
    }
  }
  return files
}

/** Read a file with a size ceiling; returns null when unreadable or too big. */
function readBounded(file) {
  try {
    const info = statSync(file)
    if (info.size > MAX_FILE_BYTES) return null
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/**
 * Audit one package directory.
 *
 * @param {string} dir - absolute path of the package root.
 * @param {object} [options] - `{ maxFiles, includeNodeModules, ignorePatterns }`.
 * @returns {object} report `{ ok, dir, name, version, files, bytes, findings, summary, caveats }`
 */
export function auditPackage(dir, options = {}) {
  const caveats = [
    'Static textual audit only: it reads files, it does not run or sandbox the package.',
    'A clean report means no known signal was found in the files read — not that the package is safe.',
    'Binary assets and minified bundles are matched by name only; their behaviour is not analysed.',
  ]
  if (!existsSync(dir)) {
    return { ok: false, error: `path does not exist: ${dir}`, findings: [], caveats }
  }
  let manifest = null
  const manifestPath = join(dir, 'package.json')
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch (error) {
      return { ok: false, error: `package.json is not valid JSON: ${errorLine(error)}`, findings: [], caveats }
    }
  } else {
    caveats.push('No package.json at this path: the directory was scanned as loose sources.')
  }

  const findings = manifestSignals(manifest)
  const files = collectFiles(dir, options)
  let bytes = 0
  let scanned = 0
  const ignore = (options.ignorePatterns ?? []).map(pattern => {
    try {
      return new RegExp(pattern)
    } catch {
      return null
    }
  }).filter(Boolean)

  for (const file of files) {
    const text = readBounded(file)
    if (text === null) continue
    scanned += 1
    bytes += text.length
    const relativePath = relative(dir, file).replaceAll('\\', '/')
    if (ignore.some(pattern => pattern.test(relativePath))) continue
    const lines = text.split(/\r?\n/)
    for (const signal of SIGNALS) {
      // Per-file, per-signal: report the first hit only. A report that lists
      // the same capability forty times is not more useful, it is less usable.
      for (let index = 0; index < lines.length; index++) {
        if (!signal.re.test(lines[index])) continue
        findings.push({
          id: signal.id,
          capability: signal.capability,
          severity: signal.severity,
          label: signal.label,
          file: relativePath,
          line: index + 1,
          snippet: lines[index].trim().slice(0, 200),
        })
        break
      }
    }
  }

  const bySeverity = { info: 0, low: 0, medium: 0, high: 0, critical: 0 }
  for (const finding of findings) bySeverity[finding.severity] = (bySeverity[finding.severity] ?? 0) + 1
  const capabilities = [...new Set(findings.map(finding => finding.capability))].sort()
  const level = bySeverity.critical > 0 ? 'critical'
    : bySeverity.high > 0 ? 'high'
      : bySeverity.medium > 0 ? 'medium'
        : bySeverity.low > 0 ? 'low' : 'info'

  return {
    ok: true,
    dir,
    name: manifest?.name ?? null,
    version: manifest?.version ?? null,
    hasInstallScripts: ['preinstall', 'install', 'postinstall', 'prepare'].some(hook => typeof manifest?.scripts?.[hook] === 'string'),
    dependencyCount: Object.keys({ ...manifest?.dependencies, ...manifest?.optionalDependencies }).length,
    scannedFiles: scanned,
    totalFiles: files.length,
    bytes,
    bytesLabel: formatBytes(bytes),
    level,
    bySeverity,
    capabilities,
    findings: findings.sort((a, b) => severityRank(b.severity) - severityRank(a.severity)),
    caveats,
  }
}

/**
 * Build a profile inventory: the trust-relevant facts that change when the user
 * installs a plugin or switches profile, so two inventories can be diffed.
 *
 * @param {object} input - `{ profileDir, homeDir }`.
 */
export function buildProfileInventory({ profileDir, homeDir }) {
  const inventory = { capturedAt: new Date().toISOString(), profileDir, dependencies: {}, bundles: [], patchBytes: 0, patchLines: 0, homeDshFiles: [] }
  const manifestPath = join(profileDir, 'package.json')
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      inventory.name = manifest.name ?? null
      inventory.dependencies = { ...manifest.dependencies }
      inventory.bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? [...manifest.dsh.profile.bundles] : []
    } catch (error) {
      inventory.manifestError = errorLine(error)
    }
  }
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (existsSync(patchPath)) {
    const text = readBounded(patchPath) ?? ''
    inventory.patchBytes = text.length
    inventory.patchLines = text.split(/\r?\n/).length
    inventory.patchRowIds = [...text.matchAll(/^\s*-\s*id:\s*['"]?([A-Za-z0-9@._/-]+)['"]?/gm)].map(match => match[1])
  }
  if (homeDir && existsSync(homeDir)) {
    try {
      inventory.homeDshFiles = readdirSync(homeDir, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.startsWith('dsh'))
        .map(entry => entry.name)
        .sort()
    } catch {
      // An unreadable home simply contributes no file list.
    }
  }
  return inventory
}

/**
 * Diff two profile inventories.
 *
 * @returns {{ added: object[], removed: object[], changed: object[] }}
 */
export function diffInventories(before, after) {
  const added = []
  const removed = []
  const changed = []
  const beforeDeps = before?.dependencies ?? {}
  const afterDeps = after?.dependencies ?? {}
  for (const [name, spec] of Object.entries(afterDeps)) {
    if (!(name in beforeDeps)) added.push({ kind: 'dependency', name, value: spec })
    else if (beforeDeps[name] !== spec) changed.push({ kind: 'dependency', name, before: beforeDeps[name], after: spec })
  }
  for (const [name, spec] of Object.entries(beforeDeps)) {
    if (!(name in afterDeps)) removed.push({ kind: 'dependency', name, value: spec })
  }
  const beforeBundles = new Set(before?.bundles ?? [])
  const afterBundles = new Set(after?.bundles ?? [])
  for (const name of afterBundles) if (!beforeBundles.has(name)) added.push({ kind: 'bundle', name })
  for (const name of beforeBundles) if (!afterBundles.has(name)) removed.push({ kind: 'bundle', name })
  const beforeRows = new Set(before?.patchRowIds ?? [])
  const afterRows = new Set(after?.patchRowIds ?? [])
  for (const id of afterRows) if (!beforeRows.has(id)) added.push({ kind: 'patch-row', name: id })
  for (const id of beforeRows) if (!afterRows.has(id)) removed.push({ kind: 'patch-row', name: id })
  if ((before?.patchBytes ?? 0) !== (after?.patchBytes ?? 0)) {
    changed.push({ kind: 'patch-size', before: formatBytes(before?.patchBytes ?? 0), after: formatBytes(after?.patchBytes ?? 0) })
  }
  return { added, removed, changed }
}

/** Security-baseline findings for one profile directory (no package scanning). */
export function baselineCheck({ profileDir, homeDir, workspaceDir }) {
  const findings = []
  const check = (condition, severity, label, detail) => {
    if (condition) findings.push({ severity, label, detail })
  }
  const manifestPath = join(profileDir ?? '', 'package.json')
  if (profileDir && existsSync(manifestPath)) {
    const text = readBounded(manifestPath) ?? ''
    check(/"link:|file:/i.test(text), 'medium', 'profile links a local package by path', 'A linked package is code outside the managed install; its updates are not vetted by any registry.')
  }
  const patchPath = join(profileDir ?? '', 'cordis.patch.yml')
  if (profileDir && existsSync(patchPath)) {
    const text = readBounded(patchPath) ?? ''
    check(/danger-full-access/.test(text), 'high', 'profile patch requests danger-full-access', 'Every session in this profile can write anywhere the process can write.')
    check(/!!js/.test(text), 'medium', 'profile patch contains JavaScript expressions', 'Patch expressions run inside the host process at composition time.')
    check(/permission.?preset|autoApprove|approval\s*:\s*(never|off)/i.test(text), 'medium', 'profile patch relaxes approval', 'Tool calls may run without a human in the loop.')
    check(/(api[_-]?key|token|secret)\s*:\s*['"][^'"]{12,}/i.test(text), 'critical', 'profile patch embeds a literal credential', 'Rotate it and move it to the credentials store.')
  }
  const homeCreds = join(homeDir ?? '', '.credentials.yaml')
  check(homeCreds && existsSync(homeCreds), 'info', 'credentials file present', 'Managed credentials live in .credentials.yaml; never copy it into a workspace or a patch.')
  if (workspaceDir) {
    const dshDir = join(workspaceDir, '.dsh')
    check(existsSync(dshDir), 'info', 'workspace carries a project-scoped .dsh directory', 'Project scope can add MCP servers and configuration for this workspace only.')
    check(existsSync(join(workspaceDir, '.env')), 'medium', 'workspace contains a .env file', 'Project .env values are inherited by tool subprocesses.')
  }
  return {
    findings: findings.sort((a, b) => severityRank(b.severity) - severityRank(a.severity)),
    level: findings.some(f => f.severity === 'critical') ? 'critical'
      : findings.some(f => f.severity === 'high') ? 'high'
        : findings.some(f => f.severity === 'medium') ? 'medium' : 'low',
    caveats: ['Baseline checks inspect configuration text only; they do not verify that the named plugins behave as described.'],
  }
}
