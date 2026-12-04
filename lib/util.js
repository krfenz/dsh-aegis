/**
 * Dependency-free helpers shared by every dsh-aegis module.
 *
 * Everything in `lib/` is plain Node ESM with no DSH import, so each module can
 * be unit-tested by a bare `node --test` and keeps the plugin loadable even when
 * an optional host service is absent.
 */

/** Deep key-sort then stringify: two argument objects that differ only in key order canonicalize alike. */
export function canonicalize(value) {
  return JSON.stringify(sortJson(value))
}

/** Recursively sort object keys (arrays keep their order). */
export function sortJson(value) {
  if (Array.isArray(value)) return value.map(sortJson)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortJson(value[key])
    return out
  }
  return value
}

/** Compile one `*`-wildcard pattern into an anchored RegExp; every other metacharacter is literal. */
export function wildcardToRegExp(pattern) {
  const escaped = String(pattern).replace(/[|\\{}()[\]^$+?.]/g, String.raw`\$&`)
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`)
}

/** Test a name against a list of wildcard patterns; an empty list matches nothing. */
export function matchesAny(name, patterns) {
  for (const pattern of patterns ?? []) {
    try {
      if (wildcardToRegExp(pattern).test(name)) return true
    } catch {
      // A malformed user pattern must not break call classification.
    }
  }
  return false
}

/** Head-truncate a string and report how much was dropped. */
export function preview(text, limit = 200) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}… (+${value.length - limit} chars)`
}

/** Stable short hash for de-duplication keys (not a security primitive). */
export function shortHash(text) {
  let hash = 2166136261
  const value = String(text)
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/** Filesystem-safe timestamp used in snapshot ids. */
export function stamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '')
}

/** Clamp a number into a range, falling back when the input is not finite. */
export function clamp(value, min, max, fallback = min) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

/** Human byte size. */
export function formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) return '0 B'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(2)} MB`
}

/** A monotonic-ish identifier for one process lifetime of the plugin. */
export function instanceId() {
  return `aegis-${process.pid}-${Date.now().toString(36)}`
}

/** Read one config field that may be a plain value or a cosmokit volatile reference. */
export function readConfigField(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

/** Collapse a config object one level deep, unwrapping volatile references. */
export function readConfig(config) {
  const source = config === null || typeof config !== 'object' ? {} : config
  const out = {}
  for (const key of Object.keys(source)) out[key] = readConfigField(source[key])
  return out
}

/** Run `fn`, returning `{ ok, value }` or `{ ok: false, error }` without throwing. */
export function attempt(fn, fallback = undefined) {
  try {
    return { ok: true, value: fn() }
  } catch (error) {
    return { ok: false, error, value: fallback }
  }
}

/** Await `fn` and swallow a rejection, reporting it through the returned record. */
export async function attemptAsync(fn, fallback = undefined) {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    return { ok: false, error, value: fallback }
  }
}

/** First line of an error, bounded — diagnostics should fit one line. */
export function errorLine(error) {
  const value = error && typeof error === 'object' ? (error.message ?? error.code ?? String(error)) : String(error)
  return String(value).split('\n')[0].slice(0, 300)
}
