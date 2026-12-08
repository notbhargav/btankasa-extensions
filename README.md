# btankasa-extensions

Claude Code-style background work for [pi](https://github.com/earendil-works/pi), built and tested against **pi 1.8.0**. Two extensions in one package, plus a patched pi build.

| Extension | What it adds |
|---|---|
| **background** (`src/ext/background.ts`) | `bash` that moves long commands to the background and wakes the model when they end · `agent` subagents (foreground or background) · **Ctrl+B** to background whatever is running · `bg_output`, `bg_kill` · `/jobs` live panel · `/agents` |
| **monitors** (`src/ext/monitors.ts`) | `poll`, `stream` and `graph` watchers that wake the model · auto-start from `monitors.json` · `monitor_start/stop/list`, `graph_status`, `graph_ack` · `/monitors` live panel |

Both can be switched on and off separately with `pi config`.

**How waking works:** everything goes through `pi.sendMessage(..., { triggerTurn: true, deliverAs: "steer" })`. An idle agent starts a turn; a busy one sees the message after its current tool calls, before its next model call.

---

## Install

```bash
git clone https://github.com/notbhargav/btankasa-extensions ~/btankasa-extensions
pi install ~/btankasa-extensions        # loads for every session; add -l for one project only
```

pi loads the TypeScript directly from that folder, so `git pull` + `/reload` updates it. Other options:

```bash
pi install git:github.com/notbhargav/btankasa-extensions   # pi clones it (needs git access: private repo)
pi -e ~/btankasa-extensions/src/ext/background.ts           # try once, without installing
```

**No npm or GitHub on the machine?** Copy the two single-file bundles from `dist/` into `~/.pi/agent/extensions/`:

```bash
cp dist/btankasa-extensions-background.js dist/btankasa-extensions-monitors.js ~/.pi/agent/extensions/
```

Uninstall: `pi remove ~/btankasa-extensions`.

---

## Configuration

### Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PI_BG_AFTER_SECONDS` | `30` | How long a `bash` **tool call** waits before returning and leaving the command running in the background. `0` = never auto-background (stock behaviour). |
| `PI_AGENT_BG_AFTER_SECONDS` | `120` | Same for `agent` subagents. `0` = never. |
| `PI_BG_KEY` | `ctrl+b` | Key that backgrounds the running bash command / subagent. `none` disables it. |
| `BTANKASA_DELIVER` | `steer` | How wake-ups are delivered. `steer`: interrupt between tool calls. `followUp`: wait until the agent finishes what it is doing. |
| `BTANKASA_LOG_CAP_MB` | `50` | Maximum size of one job log; output past it is dropped (the job keeps running). |
| `BTANKASA_SUBAGENT` | (set by the extension) | Set to `1` in subagent processes so they run stock pi. Do not set it yourself. |

Put them in your shell profile, e.g. `export PI_BG_AFTER_SECONDS=15` in `~/.zshrc`.

### bash: `timeout` vs. backgrounding

- `timeout` (set by the model per call) is the **command** timeout: the process is killed after that many seconds of total run time, foreground or background. Unset = no limit, as in stock pi.
- `PI_BG_AFTER_SECONDS` is the **tool-call** wait: the call returns, the command keeps running.

| Command | Result |
|---|---|
| finishes in 5 s | normal result |
| 4 min, no `timeout` | tool returns at 30 s; at ~4 min the model is woken with exit code + last 40 lines |
| 20 min, `timeout: 600` | tool returns at 30 s; killed at 600 s; model woken with "timed out" |
| `timeout: 10` | killed at 10 s in the foreground; normal timeout error |

Esc before backgrounding kills the command (stock behaviour). After it is backgrounded, Esc no longer touches it: use `bg_kill`, `/jobs kill <id>` or `k` in the panel.

### Ctrl+B and pi's own binding

pi binds Ctrl+B to "cursor left" in the editor (the left arrow does the same). The extension takes Ctrl+B over, and pi prints a one-line notice at startup:

```
Extension shortcut conflict: 'ctrl+b' is built-in shortcut for tui.editor.cursorLeft ... Using .../background.ts
```

To silence it, drop Ctrl+B from cursor-left in `~/.pi/agent/keybindings.json`:

```json
{ "tui.editor.cursorLeft": ["left"] }
```

Or pick another key: `PI_BG_KEY=ctrl+shift+b`. While the model waits on a command, pi's working line shows `sh-3 running · ctrl+b to background` (UI only; the model is not told about the key).

---

## Background jobs

- `/jobs` opens the live panel: running jobs first, then newest. **Enter** opens a job: live output (bash) or live transcript (subagent).
  Keys: `↑↓` select/scroll · `PgUp PgDn` · `g`/`G` top/bottom · `f` follow · `k` kill · `Esc` back/close.
- `/jobs sh-3` opens one job directly; `/jobs kill sh-3` stops it.
- The model has `bg_output {id?, lines?}` and `bg_kill {id}`.
- Job ids are short and sequential (`sh-3` for bash, `ag-4` for subagents, one counter). Numbering continues across `/reload` and `/resume` within a session, so an id in an old message never means a different job.
- The footer shows `⏳ N bg jobs`.
- Running background jobs are listed in a `background_jobs` system-prompt section, so the model keeps track of them after compaction. The section only changes when a job starts or ends, so it does not invalidate the prompt cache.

**Logs** live next to the session file: `~/.pi/agent/sessions/<project>/<session>.jobs/<YYYYMMDD-HHMMSS>-<id>.log`. Sessions without a file (`--no-session`, subagents) use `$TMPDIR/btankasa-extensions/<pid>/`. Watch one from another terminal with `tail -f <path>` (the path is in every result and wake-up).

**Lifecycle:** jobs belong to the session runtime. `/new`, `/resume`, `/fork`, `/reload` and quitting kill running jobs; logs stay.

## Subagents

`agent {task, agent?, description?, run_in_background?}` runs a separate `pi -p --no-session` process with its own context window and returns its final answer. Several calls in one message run in parallel. Background subagents wake the model with their answer.

Agent definitions are Markdown with frontmatter in `~/.pi/agent/agents/` (global) or `.pi/agents/` (trusted projects only). See `examples/agents/scout.md`. `/agents` lists them.

```markdown
---
name: scout
description: Fast read-only codebase recon
tools: read, grep, find, ls, bash
model: provider/model-id        # optional, default: the parent's model
---
System prompt...
```

Subagents get the same global MCP servers as the parent (they are normal pi processes). Note: `tools:` does not remove MCP tools; list `mcp__…` patterns there to restrict them.

## Monitors

Configured in `~/.pi/agent/monitors.json` (global) and `.pi/monitors.json` (project, only if the project is trusted); project entries replace global ones with the same name. They start with the session; `/monitors reload` re-reads the files. The model can also start them with `monitor_start`.

```jsonc
[
  // poll: run every `interval` s, alert when output changes and matches `when`
  { "name": "ci", "mode": "poll", "interval": 30,
    "command": "gh run list -L1 --json status,conclusion -q '.[0] | \"\\(.status) \\(.conclusion)\"'",
    "when": "completed", "message": "CI finished: {output}. Investigate failures." },

  // stream: long-lived command; each line matching `when` is an event (batched, with cooldown)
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

| Field | Modes | Default | Meaning |
|---|---|---|---|
| `name`, `mode`, `command` | all | required | `mode` is `poll`, `stream` or `graph` |
| `cwd` | all | session cwd | relative to the session cwd |
| `interval` | poll, graph | `30` | seconds between runs (runs never overlap) |
| `when` | poll, stream | | regex filter |
| `message` | all | `[monitor <name>] <output>` | template with `{output}`, `{name}` |
| `cooldown` | all | `10` | minimum seconds between alerts |
| `alertOnStart` | poll, graph | poll `false`, graph `true` | alert on the first run |
| `restart` | stream | `true` | restart with back-off when the command exits |
| `enabled` | all | `true` | keep in the file without starting |
| `transform` | graph | | `jq` expression producing an array of nodes |
| `id`, `state`, `edges` | graph | `id`, `state`, `deps` | field names in each node (dot paths) |
| `fields` | graph | | node fields to include in alerts |
| `rules` | graph | required | see below |
| `ignore` | graph | | regex of node ids to skip |
| `recover` | graph | `true` | also report issues that clear |

**Graph rules:** `to` (+ optional `from`) = node entered a state · `state` + `stuckFor` (s) = stayed too long · `field` + `gt`/`lt`/`eq` = value test · `removed` = node disappeared. An issue is reported once and again only after it clears. When several nodes fail together, nodes downstream (via `edges`) of another failing node are listed as fallout under the root cause:

```
[monitor pipeline] 1 new issue(s):
  ✗ ingest: running → failed (error=OOMKilled)  [rule: → failed|error]
      downstream affected: transform, publish
```

`/monitors` opens a panel (state, recent alerts sent to the model; `k` stops a monitor). A command that fails 3 runs in a row produces one alert; the footer shows `👁 N monitors (M failing)`. Running monitors are listed in a `monitors` system-prompt section that survives compaction.

---

## Memory

pi has no built-in memory beyond **context files**: `~/.pi/agent/AGENTS.md` (every session) and `AGENTS.md`/`CLAUDE.md` in the project and its parents. Edit those for durable instructions. Compaction keeps a structured summary (goal, decisions, progress, next steps) and can be tuned with `compaction.reserveTokens` / `keepRecentTokens` in settings.

These extensions do not add a memory system; existing packages do it well. Read their source before installing (extensions run with your permissions):

| Need | Package | Notes |
|---|---|---|
| Memory across sessions | [`pi-memory`](https://github.com/jayzeng/pi-memory) (`pi install npm:pi-memory`) | `MEMORY.md` + daily logs + scratchpad in `~/.pi/agent/memory/`; optional semantic search via qmd; cache-stable prompt snapshots. One global store (no per-project split). |
| Long sessions / compaction | [`pi-observational-memory`](https://github.com/elpapi42/pi-observational-memory) (`pi install npm:pi-observational-memory`) | Records observations and reflections while you work so compaction is fast and loses less; `recall` tool. Makes extra model calls. |

What this package does for memory: running jobs and monitors are kept in the system prompt (see above), so compaction never makes the model lose track of work it started.

---

## Patched pi (long directory names)

pi 1.8.0 names each project's session folder after its full path (`/a/b` → `--a-b--`). When that name exceeds the 255-byte filesystem limit (deep paths, or paths with CJK characters), pi fails with `ENAMETOOLONG` ([pi#9836](https://github.com/earendil-works/pi/issues/9836), not fixed upstream).

`patches/pi-1.8.0-long-session-dir-names.patch` keeps the existing name when it fits (existing sessions are untouched) and otherwise uses `--<16-hex sha256 of the path>-<last ~200 bytes of the path>--`. It adds tests; pi's session-manager suite passes (131 tests), and the full suite has the same 2 failures as unpatched 1.8.0 (`package-command-paths.test.ts`).

Prebuilt **linux-x64** binary: see the [Releases](https://github.com/notbhargav/btankasa-extensions/releases/tag/v0.1.0) page.

```bash
tar -xzf pi-linux-x64.tar.gz      # keep `pi` next to its asset folders
./pi --version                     # 1.8.0
sudo ln -s "$PWD/pi" /usr/local/bin/pi   # or put the folder on PATH
```

The binary bundles the Bun runtime (no Node needed) but links glibc dynamically, so it needs a glibc-based Linux (not Alpine/musl). Extensions still load normally.

### Build it yourself

```bash
scripts/build-pi.sh --platform linux-x64 --test     # → build/pi-linux-x64.tar.gz
```

Needs git, Node ≥ 22, npm (pi's own monorepo builds with npm workspaces) and [Bun](https://bun.sh) (Bun cross-compiles any platform from any host: `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `windows-x64`, `windows-arm64`). On macOS the script ad-hoc signs darwin builds; without that, Apple Silicon kills the binary (exit 137). To move to a new pi release, regenerate the patch against it as `patches/pi-<version>-*.patch` and pass `--version v<version>`.

---

## Develop

Uses [Bun](https://bun.sh) for install, tests and bundling:

```bash
bun install
bun run typecheck   # tsc --noEmit against pi 1.8.0's types
bun run test        # offline harness: fake pi API, real processes, no model calls (16 tests)
bun run bundle      # dist/btankasa-extensions-{background,monitors}.js (bun build)
```

Layout: `src/ext/*.ts` are the two extension entry points; `src/jobs.ts` (job registry, `bg_*`, `/jobs`), `src/bash.ts` (wraps pi's own bash tool), `src/agent.ts` (subagents), `src/monitor.ts` (monitors), `src/panel.ts` (overlay), `src/notify.ts` (wake-ups), `src/proc.ts` (process helpers).

## Changelog

### 0.1.0
- `background` extension: auto-backgrounding `bash` (wraps pi's own bash tool), `agent` subagents (foreground or background), Ctrl+B to background the running command or subagent (with a working-line hint), `bg_output`, `bg_kill`, `/jobs` live panel, `/agents`.
- `monitors` extension: `poll`, `stream` and `graph` monitors (per-node rules, root-cause grouping, recovery, mute), auto-start from `monitors.json`, `/monitors` live panel.
- Running jobs and monitors listed in the system prompt (survives compaction, cache-stable).
- Job logs next to the session file, capped at 50 MB; job ids continue across reloads.
- Patched pi 1.8.0 build for long directory names (`patches/`, `scripts/build-pi.sh`).
