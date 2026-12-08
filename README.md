# pi-agentic

Claude Code-style background work for [pi](https://github.com/earendil-works/pi) (built against pi 1.8.0):

| Feature | What it does |
|---|---|
| `bash` (override) | Commands still running after `PI_BG_AFTER_SECONDS` (default 30) move to the background; the model is woken with exit code + output tail when they end. `run_in_background: true` backgrounds immediately. Reuses pi's own bash tool, so streaming, truncation and rendering are unchanged. |
| `agent` | Subagent in a separate `pi` process (own context window). Foreground, or background via `run_in_background` / after `PI_AGENT_BG_AFTER_SECONDS` (default 120). Parallel calls run in parallel. |
| Monitors | `poll`, `stream` and `graph` watchers that wake the model. Auto-start from `monitors.json`; the model can start/stop them with tools. |
| `bg_output`, `bg_kill`, `/jobs` | Inspect and stop background jobs. |
| `/agents`, `/monitors` | List agent definitions and monitors (`/monitors reload`, `/monitors stop <name>`). |

All wake-ups go through `pi.sendMessage(..., { triggerTurn: true, deliverAs: "steer" })`: an idle agent starts a turn; a busy one sees the message after its current tool calls. Set `PI_AGENTIC_DELIVER=followUp` to wait until it is done instead.

## Install

```bash
git clone <this repo> ~/pi-agentic
pi install ~/pi-agentic          # global; add -l for one project
# or try it once:
pi -e ~/pi-agentic/src/index.ts
```

No build step: pi loads the TypeScript directly. `dist/pi-agentic.js` is a single-file bundle for machines without npm (`pi -e dist/pi-agentic.js`, or copy it into `~/.pi/agent/extensions/`).

## Timeouts

- `timeout` on `bash` is the **command** timeout: the process is killed after that many seconds of total run time, including time spent in the background. Unset means no limit (same as stock pi).
- `PI_BG_AFTER_SECONDS` is how long the **tool call** waits before returning and leaving the command in the background. `0` disables auto-backgrounding (stock behaviour).
- Esc before backgrounding kills the command (stock behaviour). After it is backgrounded, Esc no longer touches it: use `bg_kill`.

## Monitors

`~/.pi/agent/monitors.json` (global) and `.pi/monitors.json` (project, loaded only if the project is trusted). Project entries replace global ones with the same name.

```jsonc
[
  // poll: run every `interval` s, alert when output changes and matches `when`
  { "name": "ci", "mode": "poll", "interval": 30,
    "command": "gh run list -L1 --json status,conclusion -q '.[0] | \"\\(.status) \\(.conclusion)\"'",
    "when": "completed", "message": "CI finished: {output}. Investigate failures." },

  // stream: long-lived command, each matching line is an event (batched, with cooldown)
  { "name": "errors", "mode": "stream", "command": "tail -F logs/app.log", "when": "ERROR|panic", "cooldown": 20 },

  // graph: JSON nodes, per-node rules, root-cause grouping, recovery messages
  { "name": "pipeline", "mode": "graph", "interval": 15,
    "command": "mytool graph status --json",
    "transform": ".nodes | map({id, state: .status, deps: .upstream, error})",
    "fields": ["error"],
    "rules": [
      { "to": ["failed", "error"] },
      { "from": "running", "to": "degraded" },
      { "state": "pending", "stuckFor": 600 },
      { "field": "retries", "gt": 3 },
      { "removed": true }
    ],
    "ignore": "^scratch-" }
]
```

Common fields: `name`, `mode`, `command`, `cwd`, `interval` (30), `when`, `message` (`{output}`, `{name}`), `cooldown` (10), `alertOnStart` (poll: false, graph: true), `enabled`.
Stream: `restart` (true, with back-off). Graph: `transform` (jq), `id`/`state`/`edges` field names (defaults `id`, `state`, `deps`), `fields`, `rules`, `ignore`, `recover` (true).

Graph rules: `to` (+ optional `from`) = entered a state; `state` + `stuckFor` = stayed in a state too long; `field` + `gt`/`lt`/`eq` = value test; `removed` = node disappeared. An issue is reported once and again only after it clears. When several nodes fail together, nodes downstream (via `deps`) of another failing node are listed as fallout under the root cause.

Model tools: `monitor_start`, `monitor_stop`, `monitor_list`, `graph_status {name, node?}`, `graph_ack {name, node, minutes}` (mute a node while fixing it).

A command that fails 3 times in a row produces one alert; the footer shows failing monitors.

## Subagents

Definitions are Markdown with frontmatter in `~/.pi/agent/agents/` or `.pi/agents/` (trusted projects). See `examples/agents/`.

```markdown
---
name: scout
description: Fast read-only codebase recon
tools: read, grep, find, ls, bash
model: provider/model-id        # optional, default = parent's model
---
System prompt...
```

Subagents run stock pi (`PI_AGENTIC_SUBAGENT=1` disables this extension inside them), with `--no-session`. Transcripts go to the job log shown in the result.

## Lifecycle

Jobs and monitors belong to the session runtime: `/new`, `/resume`, `/fork`, `/reload` and quit stop them; monitors restart from config at the next `session_start`. Logs: `$TMPDIR/pi-agentic/<pid>/`.

## Develop

```bash
npm install
npm run typecheck
npm test            # offline harness: fake pi API, real processes, no model calls
npm run bundle      # dist/pi-agentic.js
```
