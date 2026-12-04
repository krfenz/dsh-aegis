![Aegis panel schematic](preview.svg)

# Aegis Guard

**Governance for agent tool calls — in one composer-dock panel, with no page of its own.**

Aegis sits next to the chat composer. It watches what the agent is about to do, and keeps a
record of what it already did: one click gives you the guard state, the last end-of-turn diff
audit, and a checkpoint of the session.

There is no dashboard route, no iframe, and no second application in `document.body`. The chip
opens an inline panel inside the composer dock, so it inherits the host theme and is never
clipped by the editor.

## What it solves

Long agent sessions go wrong in a few predictable ways. Aegis puts a read-only report on each one:

| Risk | What Aegis shows |
| --- | --- |
| Destructive commands (`Remove-Item -Recurse`, `git reset --hard`) | a deny/ask decision in the host approval flow, with the matched rule |
| A loop that repeats the same failing call | breaker state: repeats, failures and steps per turn |
| Silent regressions after a turn | end-of-turn `git diff` audit with high/critical findings |
| Context quietly filling up | a per-compartment estimate (system / tool definitions / messages) beside the host meter |
| "What did it actually do?" | checkpoint records: calls, touched files, turn and step |

## The panel

- **Chip** — `AEGIS`. Click it to open or close the panel; it keeps your editor focus.
- **Panel** — status text from `/aegis status`, then `Toggle`, `Checkpoint`, `Refresh`.
- Everything is a `--dsw-alias-*` theme token, so light and dark themes both work.
- Turning the plugin off never removes stored snapshots.

## Tools

| Tool | Purpose |
| --- | --- |
| `aegis_status` | plugin state, module switches, gate/breaker modes, last audit |
| `aegis_scan` | static capability audit of a package directory (subprocess, deletion, egress, env reads, install scripts, native binaries) |
| `aegis_diff` | audit a `git diff` for high/critical changes |
| `aegis_mcp` | audit the MCP servers configured for this profile |
| `aegis_baseline` | profile + workspace baseline check (danger-full-access, links, credentials) |
| `aegis_context` | context composition estimate, advice on trimming |
| `aegis_checkpoint` | create / list / plan / clear session snapshots |
| `aegis_bench` | the opt-in evaluation bench (`run`, `recent`, `history`, `cancel`) |

Also available as `/aegis status | on | off | toggle | checkpoint | cleanup`.

## Configuration

```yaml
# cordis.patch.yml under the profile's aegis row
config:
  enabled: true              # master switch
  breaker: { mode: off }     # off | warn | halt
  gate: { mode: audit }      # audit | enforce | off
  modules: { guard: true, checkpoint: true, contextLens: true, evalBench: true }
  autoAudit: { enabled: false, maxFindings: 5, root: "" }  # root "" = the session workspace
  contextLens: { warnRatio: 0.72 }
  snapshot: { keep: 20 }
```

## Data and privacy

Snapshots are written under `<DSH home>/aegis/<profile>/snapshots/sessions/<session>/`. Nothing
leaves the machine: no network calls, no telemetry, no file contents beyond the paths a call
touched. `aegis_scan` and `aegis_baseline` read configuration text only.

## Limits

- The context report is an **estimate**; the host meter stays authoritative.
- The gate is a pattern matcher for common destructive commands, not a sandbox.
- `evalBench` needs an `llm` service and only runs when you call it.

## Links

- Source: <https://github.com/krfenz/dsh-aegis>
- Issues: <https://github.com/krfenz/dsh-aegis/issues>
- License: MIT
