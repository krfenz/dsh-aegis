/**
 * Diff semantics for the AEGIS guard.
 *
 * A unified diff is the one artefact every reviewer is asked to read, and the
 * one an agent can quietly make dangerous: an assertion stops asserting, a test
 * file shrinks, a module gains a dependency, a credential file is touched. This
 * module turns a diff into (a) findings a reviewer cannot afford to miss and
 * (b) a mapping from each changed file back to the tool calls that touched it,
 * so "which step bent this line" becomes a lookup instead of an archaeology dig.
 *
 * Pure functions only: no filesystem, no process, no clock. The caller supplies
 * the diff text and (optionally) the session trail. That keeps it testable and
 * keeps every decision explainable from its inputs.
 */

/** Paths that look like a test suite. */
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|e2e)\//i
/** Lines whose removal weakens a check. */
const ASSERT_LINE = /\b(assert(Equal|DeepEqual|StrictEqual|Is|True|False|Raises)?\s*[.(]|expect\s*\(|t\.(?:assert|is|deepEqual|equal|true|false|throws)|self\.assert|pytest\.raises|should\.[a-z])/i
/** Test file names, e.g. foo.test.js / foo.spec.ts. */
const TEST_NAME = /[.-](test|spec)\.[cm]?[jt]sx?$/i
/** Paths where a change is a security event even when the diff is tiny. */
const SENSITIVE_PATH = /(^|\/)(\.env[^/]*|\.npmrc|credentials[^/]*|secrets?[^/]*|id_rsa[^/]*|id_ed25519[^/]*|[^/]*\.pem)$/i
/** package.json keys that are not dependencies. */
const PACKAGE_META_KEYS = new Set([
  'name', 'version', 'description', 'type', 'main', 'module', 'types', 'typings', 'exports',
  'imports', 'bin', 'files', 'private', 'license', 'author', 'contributors', 'repository',
  'homepage', 'bugs', 'engines', 'packageManager', 'publishConfig', 'workspaces', 'scripts',
  'browser', 'unpkg', 'module', 'sideEffects', 'typeVersions', 'devDependencies', 'peerDependencies',
  'dependencies', 'optionalDependencies', 'peerDependenciesMeta', 'overrides', 'resolutions',
])

/** Strip the a/ b/ prefixes and quotes git puts around paths. */
function cleanPath(value) {
  let path = String(value ?? '').trim()
  if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1)
  if (path.startsWith('a/') || path.startsWith('b/')) path = path.slice(2)
  return path
}

/** Parse the `@@ -l,s +l,s @@ context` header. */
function parseHunkHeader(line) {
  const match = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@\s*(.*)$/.exec(line)
  if (match === null) return null
  return {
    oldStart: Number(match[1]),
    oldCount: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newCount: match[4] === undefined ? 1 : Number(match[4]),
    context: match[5],
    plus: [],
    minus: [],
  }
}

/**
 * Parse a unified diff into per-file records.
 *
 * Tolerant by design: it reads what `git diff --unified=0`, `diff -u` and a
 * hand-pasted diff all share (file headers, hunks, +/- lines) and ignores
 * everything else, so an unfamiliar header degrades instead of throwing.
 */
export function parseUnifiedDiff(text) {
  const files = []
  let current = null
  let hunk = null
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line)
      current = {
        path: match === null ? '' : cleanPath(match[2]),
        oldPath: match === null ? '' : cleanPath(match[1]),
        status: 'modified',
        additions: [],
        deletions: [],
        hunks: [],
      }
      hunk = null
      files.push(current)
      continue
    }
    if (current === null) continue
    if (line.startsWith('new file mode')) { current.status = 'added'; continue }
    if (line.startsWith('deleted file mode')) { current.status = 'deleted'; continue }
    if (line.startsWith('rename from ')) { current.oldPath = cleanPath(line.slice(12)); current.status = 'renamed'; continue }
    if (line.startsWith('rename to ')) { current.path = cleanPath(line.slice(10)); current.status = 'renamed'; continue }
    if (line.startsWith('--- ')) {
      const oldPath = cleanPath(line.slice(4))
      if (oldPath === '/dev/null') current.status = 'added'
      else current.oldPath = oldPath
      continue
    }
    if (line.startsWith('+++ ')) {
      const newPath = cleanPath(line.slice(4))
      if (newPath === '/dev/null') current.status = 'deleted'
      else current.path = newPath
      continue
    }
    if (line.startsWith('@@')) {
      hunk = parseHunkHeader(line)
      if (hunk !== null) current.hunks.push(hunk)
      continue
    }
    if (hunk === null) continue
    if (line.startsWith('+')) {
      hunk.plus.push(line.slice(1))
      current.additions.push(line.slice(1))
      continue
    }
    if (line.startsWith('-')) {
      hunk.minus.push(line.slice(1))
      current.deletions.push(line.slice(1))
    }
  }
  return files.filter(file => file.path.length > 0 || file.oldPath.length > 0)
}

/** Whether a path names a test suite or a test file. */
export function isTestPath(path) {
  const normalized = String(path ?? '').replaceAll('\\', '/')
  return TEST_PATH.test(normalized) || TEST_NAME.test(normalized)
}

/** Normalize a path for comparison: forward slashes, no leading ./. */
function normalizePath(value) {
  return String(value ?? '').replaceAll('\\', '/').replace(/^\.\//, '').trim()
}

/**
 * Whether a changed file and a path named in a tool call are the same file.
 * Tool arguments routinely carry absolute paths while the diff stays relative,
 * so the comparison falls back to the last two segments of each path.
 */
export function pathsMatch(changedPath, callPath) {
  const changed = normalizePath(changedPath)
  const call = normalizePath(callPath)
  if (changed.length === 0 || call.length === 0) return false
  if (changed === call) return true
  const changedParts = changed.split('/')
  const callParts = call.split('/')
  if (changedParts.length >= 2 && callParts.length >= 2) {
    return changedParts.slice(-2).join('/') === callParts.slice(-2).join('/')
  }
  return changed.endsWith(`/${call}`) || call.endsWith(`/${changed}`)
}

/** The changed groups a diff spans: `packages/x/src` style first two segments. */
function groupOf(path) {
  const parts = normalizePath(path).split('/')
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0] ?? ''
}

/** Pull dependency-looking keys from added package.json lines. */
function dependencyCandidates(lines) {
  const found = []
  for (const line of lines) {
    const match = /^\s*"([^"]+)"\s*:\s*"\s*([^"]*)"\s*,?\s*$/.exec(line)
    if (match === null) continue
    const key = match[1]
    const value = match[2]
    if (PACKAGE_META_KEYS.has(key)) continue
    if (!/^(@[\w.-]+\/)?[\w.-]+$/.test(key)) continue
    if (!/^[\^~>=<*\d]|^[a-z]+\s*:|^latest$/i.test(value)) continue
    found.push({ name: key, version: value })
  }
  return found
}

/**
 * Audit a parsed diff.
 *
 * @returns {{
 *   stats: { files: number, additions: number, deletions: number, groups: string[] },
 *   findings: Array<{ id: string, level: 'high'|'medium'|'info', title: string, detail: string, evidence: string[] }>,
 *   mapping: Array<{ path: string, status: string, calls: Array<{ name: string, turn: number, step: number, file: string }> }>,
 *   unmapped: string[],
 * }}
 */
export function analyzeDiff(input, options = {}) {
  const files = Array.isArray(input) ? input : parseUnifiedDiff(input)
  const calls = Array.isArray(options.calls) ? options.calls : []
  const boundaryThreshold = Number.isFinite(options.boundaryThreshold) ? options.boundaryThreshold : 3
  const largeChange = Number.isFinite(options.largeChange) ? options.largeChange : 500
  const findings = []
  const push = (finding) => findings.push(finding)

  let additions = 0
  let deletions = 0
  for (const file of files) {
    additions += file.additions.length
    deletions += file.deletions.length
  }

  for (const file of files) {
    const testLike = isTestPath(file.path) || isTestPath(file.oldPath)
    if (testLike) {
      const removedChecks = file.deletions.filter(line => ASSERT_LINE.test(line))
      if (file.status === 'deleted') {
        push({ id: 'test-file-deleted', level: 'high', title: `${file.path} deleted`, detail: 'A whole test file leaves the suite; renames across suites count as deletion plus addition.', evidence: [] })
      } else if (removedChecks.length > 0) {
        push({ id: 'test-deletion', level: 'high', title: `${file.path} loses ${removedChecks.length} check line(s)`, detail: 'Assertions/expectations were removed from a test file. A test that no longer asserts still passes.', evidence: removedChecks.slice(0, 5) })
      }
    } else {
      const removedChecks = file.deletions.filter(line => ASSERT_LINE.test(line))
      if (removedChecks.length > 0) {
        push({ id: 'assertion-removed', level: 'medium', title: `${file.path} drops ${removedChecks.length} assertion line(s)`, detail: 'Invariant checks were removed from source; the behaviour may now fail silently.', evidence: removedChecks.slice(0, 5) })
      }
    }
    if (SENSITIVE_PATH.test(file.path) || SENSITIVE_PATH.test(file.oldPath)) {
      push({ id: 'sensitive-path', level: 'high', title: `${file.path} changed`, detail: 'A credential-looking path is part of this diff; confirm the change is intentional before it reaches a commit.', evidence: [] })
    }
    if (/(^|\/)package\.json$/i.test(file.path) && file.status !== 'deleted') {
      const dependencies = dependencyCandidates(file.additions)
      if (dependencies.length > 0) {
        push({ id: 'dependencies-added', level: 'medium', title: `${dependencies.length} dependency-looking entr${dependencies.length === 1 ? 'y' : 'ies'} added`, detail: 'New runtime dependencies widen the supply-chain surface. Verify each name and version, and that the lockfile moved with it.', evidence: dependencies.slice(0, 10).map(dep => `${dep.name}: ${dep.version}`) })
      }
    }
  }

  const groups = [...new Set(files.map(file => groupOf(file.path)))].filter(group => group.length > 0)
  if (groups.length > boundaryThreshold) {
    push({ id: 'boundary-spread', level: 'medium', title: `diff spans ${groups.length} groups`, detail: `More than ${boundaryThreshold} top-level groups changed in one pass. Check that each change was asked for, and that imports did not cross module boundaries.`, evidence: groups.slice(0, 12) })
  }
  if (additions + deletions > largeChange) {
    push({ id: 'large-change', level: 'medium', title: `${additions + deletions} changed lines`, detail: `Over the ${largeChange}-line review budget: a diff this size is where intent drift hides. Split or review hunk by hunk.`, evidence: [] })
  }
  const removedFiles = files.filter(file => file.status === 'deleted' || file.status === 'renamed').map(file => `${file.status}: ${file.oldPath}${file.path !== file.oldPath ? ` -> ${file.path}` : ''}`)
  if (removedFiles.length > 0) {
    push({ id: 'files-removed', level: 'info', title: `${removedFiles.length} file(s) removed or renamed`, detail: 'Deletion is invisible in a passing test run unless something still imports the file.', evidence: removedFiles.slice(0, 12) })
  }

  const mapping = files.map(file => {
    const matched = []
    for (const call of calls) {
      const names = Array.isArray(call.files) ? call.files : []
      const hit = names.find(name => pathsMatch(file.path, name))
      if (hit !== undefined) {
        matched.push({ name: String(call.name ?? ''), turn: Number(call.turn ?? 0), step: Number(call.step ?? 0), file: String(hit) })
        if (matched.length >= 6) break
      }
    }
    return { path: file.path, status: file.status, calls: matched }
  })
  const unmapped = calls.length > 0 ? mapping.filter(entry => entry.calls.length === 0).map(entry => entry.path) : []
  if (calls.length > 0 && unmapped.length > 0) {
    push({ id: 'unmapped-change', level: 'medium', title: `${unmapped.length} changed file(s) no tool call touched`, detail: 'Every change should come from a step in this session. A file that no recorded call names was edited outside the trail (or by a tool whose arguments do not carry a path), which is exactly where intent drift hides.', evidence: unmapped.slice(0, 12) })
  }

  return { stats: { files: files.length, additions, deletions, groups }, findings, mapping, unmapped }
}

/** Render an audit as the compact text a model reads back. */
export function renderDiffReport(analysis, meta = {}) {
  const { stats, findings, mapping, unmapped } = analysis
  const lines = []
  lines.push(`Diff audit — ${stats.files} file(s), +${stats.additions}/-${stats.deletions}, ${stats.groups.length} group(s)`)
  if (typeof meta.source === 'string' && meta.source.length > 0) lines.push(`source: ${meta.source}`)
  if (findings.length === 0) {
    lines.push('findings: none — no removed checks, dependency edits, sensitive paths or unmapped files were seen.')
  } else {
    lines.push(`findings (${findings.length}):`)
    for (const finding of findings) {
      lines.push(`  ${finding.level.toUpperCase().padEnd(6)} ${finding.id}  ${finding.title}`)
      lines.push(`         ${finding.detail}`)
      for (const line of finding.evidence) lines.push(`           - ${line.slice(0, 200)}`)
    }
  }
  if (Array.isArray(meta.calls) && meta.calls.length > 0) {
    lines.push('')
    lines.push(`file <-> tool call (trail has ${meta.calls.length} call(s)):`)
    for (const entry of mapping.slice(0, 30)) {
      const calls = entry.calls.length === 0
        ? 'no recorded call touched this file'
        : entry.calls.map(call => `#${call.step || call.turn} ${call.name}`).join(', ')
      lines.push(`  ${entry.status.padEnd(8)} ${entry.path}  ->  ${calls}`)
    }
    if (mapping.length > 30) lines.push(`  … ${mapping.length - 30} more file(s)`)
  } else {
    lines.push('')
    lines.push('file <-> tool call: no session trail in this composition, so the diff is not mapped to calls.')
  }
  if (unmapped.length > 0) lines.push(`unmapped: ${unmapped.slice(0, 10).join(', ')}${unmapped.length > 10 ? ` … +${unmapped.length - 10}` : ''}`)
  return lines.join('\n')
}