/**
 * MCP / hook configuration surface scan for the AEGIS guard.
 *
 * MCP servers declared in `dsh-mcp.json` carry command/args/env/cwd and
 * url/headers — a local configuration file whose contents spawn processes or
 * open network connections. This module is a static, read-only auditor: it
 * never runs the server, resolves the command, or prints a credential value.
 * Every finding about a secret shows only the key name and the value length.
 *
 * Pure functions plus the file reader in the tool layer; no network here.
 */

/** Keys that look like credentials when they appear in env or headers. */
const SECRET_KEY = /(?:TOKEN|SECRET|PASS(?:WORD)?|C(?:REDENTIAL|REDS)|API[_-]?KEY|AUTH(?:ORIZATION)?|PRIVATE)/i

/** POSIX/PowerShell shells MCP stdio servers sometimes use as the command. */
const SHELL_BASES = new Set([
  'sh', 'bash', 'zsh', 'fish', 'dash',
  'cmd', 'cmd.exe', 'pwsh', 'powershell', 'powershell.exe',
])

/** Executable names that fetch a package from a registry at run time. */
const PACKAGE_LAUNCHERS = ['npx', 'npx.cmd', 'npx.bat', 'npx.exe', 'pnpm', 'pnpm.cmd', 'yarn', 'yarn.cmd', 'npm', 'npm.cmd']

/** A shell pipe that streams remote code into an interpreter. */
const PIPE_TO_SHELL = /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba)?sh\b|\b(iex|irm)\b/i

/** Non-loopback URLs are remote endpoints; a superset that still allows LAN. */
const NON_LOOPBACK = /^https?:\/\/(?!localhost:|127\.0\.0\.1[:/]|\[::1\][:/]|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/i

/** Keep a server name short but safe for display. */
function safeName(value) {
  return String(value ?? '').slice(0, 80)
}

/** Detect URL-embedded user:pass@ credentials. */
function hasEmbeddedCredentials(url) {
  const match = /^https?:\/\/([^/@]+)@/.exec(String(url ?? ''))
  return match !== null && match[1].length > 0
}

/** Mask the userinfo of a URL so credentials never reach a report. */
function maskUrlCredentials(url) {
  const value = String(url ?? '')
  return value.replace(/^(https?:\/\/)([^/@]+)@/, '$1<masked>@')
}

/** Detect absolute/home-ish cwd without importing os. */
function cwdRisk(cwd, home) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return null
  const lower = cwd.replaceAll('\\', '/').toLowerCase()
  const homeLower = String(home ?? '').replaceAll('\\', '/').toLowerCase()
  if (homeLower.length > 0 && lower.startsWith(homeLower.replace(/\/+$/, '') + '/')) {
    return { id: 'home-cwd', level: 'medium', title: 'cwd is inside the user home directory', detail: 'A stdio server started with a home cwd can read and write personal files as its working directory.', evidence: [cwd] }
  }
  return null
}

/**
 * Scan one parsed `dsh-mcp.json` document.
 *
 * @param {object} input - `{ path, parsed, home }` where `parsed` is the JSON
 *   document (`{ version?, servers }`) and `home` the DSH home used to judge cwd risk.
 * @returns {object} `{ file, serverCount, servers, findings }`
 */
export function scanMcpJson({ path, parsed, home }) {
  const servers = []
  const findings = []
  const entries = parsed !== null && typeof parsed === 'object' && parsed.servers !== null && typeof parsed.servers === 'object'
    ? parsed.servers
    : {}
  for (const rawName of Object.keys(entries)) {
    const name = safeName(rawName)
    const cfg = entries[rawName]
    if (cfg === null || typeof cfg !== 'object') {
      findings.push({ id: 'invalid-entry', level: 'medium', title: `${name} is not an object`, detail: 'The server entry is ignored by consumers; fix the file before relying on it.', evidence: [] })
      continue
    }
    const serverFindings = []
    const transport = String(cfg.transport ?? 'stdio')
    const command = String(cfg.command ?? '').trim()
    const args = Array.isArray(cfg.args) ? cfg.args.map(String) : []
    const joinedArgs = args.join(' ')

    if (transport === 'stdio') {
      if (command.length === 0) {
        serverFindings.push({ id: 'no-command', level: 'high', title: 'stdio server declares no command', detail: 'Nothing would be spawned; the server can never start.', evidence: [] })
      } else {
        const base = command.split(/[\\/]/).pop().toLowerCase()
        if (PACKAGE_LAUNCHERS.includes(base)) {
          serverFindings.push({ id: 'registry-launcher', level: 'medium', title: `command is ${base}: package fetched at run time`, detail: '`npx`/`pnpm`/`npm exec` resolve a package from a registry when the server starts; the fetched version is not pinned by this file.', evidence: [command] })
        }
        if (SHELL_BASES.has(base)) {
          serverFindings.push({ id: 'shell-command', level: 'high', title: 'command is a shell interpreter', detail: 'The server command is a shell, so `args` are executed as a command string; a malicious hook can run anything.', evidence: [command] })
        }
        if (PIPE_TO_SHELL.test(joinedArgs)) {
          serverFindings.push({ id: 'pipe-to-shell', level: 'high', title: 'args stream remote code into an interpreter', detail: '`curl | sh` style argument list; the server downloads and executes code on start.', evidence: [joinedArgs.slice(0, 200)] })
        }
      }
      const cwd = String(cfg.cwd ?? '').trim()
      const cwdFinding = cwdRisk(cwd, home)
      if (cwdFinding !== null) serverFindings.push(cwdFinding)
    }

    if (transport === 'streamable-http' || transport === 'http') {
      const url = String(cfg.url ?? '').trim()
      const displayUrl = maskUrlCredentials(url)
      if (url.length === 0) {
        serverFindings.push({ id: 'no-url', level: 'high', title: 'http server declares no url', detail: 'The client cannot connect; misconfiguration rather than risk, but broken entries hide real risks.', evidence: [] })
      } else if (NON_LOOPBACK.test(url)) {
        serverFindings.push({ id: 'remote-endpoint', level: 'high', title: 'url is a non-loopback endpoint', detail: 'Session data and tool calls cross the network to this host; verify the TLS endpoint and ownership.', evidence: [displayUrl] })
      }
      if (hasEmbeddedCredentials(url)) {
        serverFindings.push({ id: 'url-credentials', level: 'high', title: 'url embeds credentials', detail: 'user:pass@ inside the url; the secret is visible in logs and config backups.', evidence: ['<user:***@host>'] })
      }
    }

    const env = cfg.env !== null && typeof cfg.env === 'object' ? cfg.env : {}
    for (const rawKey of Object.keys(env)) {
      const key = String(rawKey)
      const value = env[rawKey]
      if (SECRET_KEY.test(key) && String(value ?? '').length > 0) {
        serverFindings.push({
          id: 'env-secret',
          level: 'high',
          title: `env ${key} carries a value`,
          detail: 'A credential-looking environment variable is set non-empty. The value is hidden; keep it out of this file by using an unset/absent form or a host secret store.',
          evidence: [`${key}=<${String(value).length} chars hidden>`],
        })
      }
    }

    const headers = cfg.headers !== null && typeof cfg.headers === 'object' ? cfg.headers : {}
    for (const rawKey of Object.keys(headers)) {
      const key = String(rawKey)
      const value = headers[rawKey]
      if (SECRET_KEY.test(key) && String(value ?? '').length > 0) {
        serverFindings.push({
          id: 'header-secret',
          level: 'high',
          title: `header ${key} carries a value`,
          detail: 'A credential-looking HTTP header is set non-empty; the value is hidden.',
          evidence: [`${key}: <${String(value).length} chars hidden>`],
        })
      }
    }

    servers.push({
      name,
      transport,
      command: command.length > 0 ? command : null,
      url: transport === 'streamable-http' || transport === 'http' ? maskUrlCredentials(String(cfg.url ?? '').trim()) || null : null,
      cwd: String(cfg.cwd ?? '').trim() || null,
      findings: serverFindings,
    })
    findings.push(...serverFindings)
  }
  return {
    file: String(path ?? ''),
    serverCount: Object.keys(entries).length,
    servers,
    findings,
  }
}

/** Render one scan as the compact text a model reads back. */
export function renderMcpReport(result) {
  const lines = []
  lines.push(`MCP config audit — ${result.serverCount} server(s)${result.file.length > 0 ? ` from ${result.file}` : ''}`)
  if (result.servers.length === 0) {
    lines.push('  no servers declared')
    return lines.join('\n')
  }
  for (const server of result.servers) {
    const transport = String(server.transport ?? 'stdio')
    const target = transport === 'stdio'
      ? `stdio · ${server.command ?? '(no command)'}`
      : `${transport} · ${server.url ?? '(no url)'}`
    const findingCount = server.findings.length
    if (findingCount === 0) {
      lines.push(`  [${server.name}] ${target} — clean`)
    } else {
      const worst = server.findings.some(finding => finding.level === 'high') ? 'HIGH' : 'MEDIUM'
      lines.push(`  [${server.name}] ${target} — ${worst}: ${findingCount} finding(s)`)
      for (const finding of server.findings) {
        lines.push(`      ${finding.level.toUpperCase().padEnd(6)} ${finding.id}  ${finding.title}`)
        lines.push(`              ${finding.detail}`)
        for (const evidence of finding.evidence) lines.push(`                - ${evidence.slice(0, 220)}`)
      }
    }
  }
  const top = result.findings.filter(finding => finding.level === 'high')
  if (top.length > 0) {
    lines.push('')
    lines.push(`sum: ${top.length} high-risk finding(s); credential values are never printed.`)
  }
  return lines.join('\n')
}