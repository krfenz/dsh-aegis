/**
 * The high-risk action classifier behind the `checkpoint` module's gate.
 *
 * The classifier is deliberately pure and pattern-driven: it never touches the
 * filesystem, so classifying a call costs microseconds and cannot itself
 * destroy anything. Risk is scored from three independent sources —
 *
 *   1. the tool's own name (a `write` is intrinsically more dangerous than a
 *      `read`),
 *   2. the *content* of the arguments (a `pwsh` running `Remove-Item -Recurse`
 *      is riskier than one running `Get-ChildItem`), and
 *   3. user rules: explicit allow rules always win, explicit deny rules and
 *      pattern rules raise the level.
 *
 * Levels: `low` (nothing special), `medium` (write/overwrite), `high` (delete,
 * destructive shell, external write), `critical` (mass delete, protected path).
 */
import { matchesAny, preview } from './util.js'

/** Ordered risk levels; higher is worse. */
export const RISK_LEVELS = ['low', 'medium', 'high', 'critical']

/** Compare two risk levels. */
export function riskRank(level) {
  const index = RISK_LEVELS.indexOf(level)
  return index < 0 ? 0 : index
}

/** Raise `current` to at least `next`. */
export function maxRisk(current, next) {
  return riskRank(next) > riskRank(current) ? next : current
}

/** Tools that mutate files or run commands, by DSH built-in name. */
const TOOL_BASELINES = new Map([
  ['read', 'low'],
  ['glob', 'low'],
  ['grep', 'low'],
  ['read_image', 'low'],
  ['write', 'medium'],
  ['edit', 'medium'],
  ['apply_patch', 'high'],
  ['pwsh', 'high'],
  ['bash', 'high'],
  ['terminal', 'high'],
])

/** Content patterns that raise a call to `high`, with a short human label. */
const HIGH_PATTERNS = [
  // POSIX destructive shell
  { re: /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+/i, label: 'recursive force delete (rm -rf)' },
  { re: /\brm\s+-[a-zA-Z]*r/i, label: 'recursive delete (rm -r)' },
  { re: /\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f|push\s+--force)\b/i, label: 'irreversible git operation' },
  { re: /\bgit\s+checkout\s+--\s+\./i, label: 'discard local changes' },
  { re: /\b(mkfs|dd\s+if=|shred)\b/i, label: 'disk-level destruction' },
  { re: /\bchmod\s+(-R\s+)?777\b/i, label: 'world-writable permissions' },
  { re: /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba)?sh\b/i, label: 'pipe-to-shell install' },
  { re: /\bsudo\b/i, label: 'privilege escalation' },
  // PowerShell destructive
  { re: /\bRemove-Item\b[^\n]*-(Recurse|Force)/i, label: 'recursive/forced deletion (Remove-Item)' },
  { re: /\bRemove-Item\b/i, label: 'deletion (Remove-Item)' },
  { re: /\b(Format-Volume|Clear-Disk|Initialize-Disk)\b/i, label: 'disk-level destruction' },
  { re: /\bSet-ExecutionPolicy\b/i, label: 'execution policy change' },
  { re: /\b(Stop-Process|taskkill)\b/i, label: 'process termination' },
  { re: /\b(reg\s+delete|Set-ItemProperty\s+HKLM|New-ItemProperty\s+HKLM)/i, label: 'registry mutation' },
  { re: /\bInvoke-Expression\b|\biex\b/i, label: 'dynamic code execution' },
  // Cross-platform secret/network exfiltration shapes
  { re: /\b(\.ssh|\.aws|\.credentials|id_rsa|\.env)\b/i, label: 'credential path referenced' },
  { re: /\b(scp|rsync|nc\s+-|netcat)\b/i, label: 'external transfer' },
]

/** Paths whose deletion is `critical` rather than `high`. */
const CRITICAL_PATH_PATTERNS = [
  /(^|[\\/])(\.git|node_modules)([\\/]|$)/i,
  /(^|[\\/])\.dsh([\\/]|$)/i,
  /^[A-Za-z]:[\\/]$/,
  /^[\\/]$/,
  /(^|[\\/])(Windows|System32|Program Files)([\\/]|$)/i,
  /^~?[\\/]?(home[\\/])?[^\\/]*$/, // a bare home directory
]

/** Tool names whose mere call shape means an external write. */
const EXTERNAL_WRITE_TOOLS = ['web_fetch', 'web_search']

/**
 * Classify one tool call.
 *
 * @param {object} input - `{ toolName, args, config }` where `config` is the resolved gate config.
 * @returns {{ level: string, reasons: string[], label: string, blocked: boolean, allowed: boolean }}
 */
export function classifyCall({ toolName, args, config }) {
  const reasons = []
  let level = TOOL_BASELINES.get(toolName) ?? 'low'

  // 1. Explicit user allow rules win over everything, including deny rules.
  if (matchesAny(toolName, config.allow)) {
    return { level: 'low', reasons: [], label: '', blocked: false, allowed: true }
  }

  // 2. Content scan: only textual argument values matter, never key names.
  const text = flattenText(args)
  if (text.length > 0) {
    for (const { re, label } of HIGH_PATTERNS) {
      if (re.test(text)) {
        reasons.push(label)
        level = maxRisk(level, 'high')
      }
    }
  }

  // 3. Path-level escalation for delete-shaped file operations.
  if (isDeleteShaped(toolName, args)) {
    const paths = extractPaths(args)
    for (const path of paths) {
      if (CRITICAL_PATH_PATTERNS.some(pattern => pattern.test(path))) {
        reasons.push(`protected path targeted: ${preview(path, 120)}`)
        level = maxRisk(level, 'critical')
      }
    }
    level = maxRisk(level, 'high')
  }

  // 4. External-write tools are worth reporting but are not destructive locally.
  if (EXTERNAL_WRITE_TOOLS.includes(toolName) && level === 'low') {
    level = 'medium'
    reasons.push('external network request')
  }

  // 5. User deny rules and patterns force at least `high` and mark the call blocked.
  let blocked = false
  if (matchesAny(toolName, config.deny)) {
    reasons.push('tool is on the deny list')
    level = maxRisk(level, 'high')
    blocked = true
  }
  if (config.patterns.length > 0 && text.length > 0) {
    for (const pattern of config.patterns) {
      try {
        if (new RegExp(pattern, 'i').test(text)) {
          reasons.push(`matched custom pattern /${pattern}/`)
          level = maxRisk(level, 'high')
          blocked = true
          break
        }
      } catch {
        // A malformed user regex must not break classification.
      }
    }
  }

  return {
    level,
    reasons: dedupe(reasons),
    label: reasons.length > 0 ? reasons[0] : '',
    blocked,
    allowed: false,
  }
}

/** Whether the gate should act on a classification at all. */
export function gateDecision(classification, mode) {
  if (mode === 'off') return 'allow'
  const rank = riskRank(classification.level)
  if (mode === 'audit') return 'record'
  if (classification.blocked) return 'deny'
  if (rank >= riskRank('critical')) return 'deny'
  if (rank >= riskRank('high')) return 'ask'
  return 'allow'
}

/** Collect every string leaf of the argument object, joined by newlines. */
function flattenText(value, depth = 0) {
  if (depth > 6) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(item => flattenText(item, depth + 1)).join('\n')
  if (value !== null && typeof value === 'object') {
    return Object.values(value).map(item => flattenText(item, depth + 1)).join('\n')
  }
  return ''
}

/** Extract plausible path-like strings from the arguments. */
function extractPaths(args) {
  const text = flattenText(args)
  const out = []
  const re = /(?:[A-Za-z]:[\\/][^\s"'`;,)]*|[\\/]{1,2}[^\s"'`;,)]+|(?:\.{1,2}[\\/])[^\s"'`;,)]*)/g
  let match
  while ((match = re.exec(text)) !== null) {
    if (match[0].length > 2) out.push(match[0])
    if (out.length > 20) break
  }
  return out
}

/** Whether a call looks like a destructive file operation (delete, move over, truncate). */
function isDeleteShaped(toolName, args) {
  if (toolName === 'write' && typeof args?.content === 'string' && args.content.length === 0) return true
  if (toolName === 'edit' && typeof args?.new_string === 'string' && args.new_string.length === 0) return true
  const command = typeof args?.command === 'string' ? args.command : ''
  return /\b(rm|del|erase|rmdir|Remove-Item|Move-Item|mv)\b/i.test(command)
}

/** Keep the first occurrence of each reason while preserving order. */
function dedupe(values) {
  const seen = new Set()
  const out = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}
