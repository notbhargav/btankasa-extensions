// src/monitor.ts
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir, truncateTail } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// src/panel.ts
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
function cleanLine(line) {
  const cr = line.lastIndexOf("\r");
  const last = cr >= 0 ? line.slice(cr + 1) : line;
  return last.replace(/\t/g, "    ").replace(/[\x00-\x08\x0B\x0C\x0E-\x1A\x1C-\x1F\x7F]/g, "");
}
var Panel = class {
  constructor(tui, theme, source, close, initialKey) {
    this.tui = tui;
    this.theme = theme;
    this.source = source;
    this.close = close;
    this.openedDirectly = Boolean(initialKey);
    this.mode = initialKey ? "detail" : "list";
    if (initialKey) this.open(initialKey);
    this.timer = setInterval(() => this.tui.requestRender(), 500);
  }
  tui;
  theme;
  source;
  close;
  mode;
  selected = 0;
  openKey;
  top = 0;
  following = true;
  timer;
  openedDirectly;
  height() {
    return Math.max(12, Math.floor(this.tui.terminal.rows * 0.85));
  }
  open(key) {
    this.openKey = key;
    this.mode = "detail";
    const item = this.current();
    this.following = item?.follow ?? false;
    this.top = 0;
  }
  current() {
    return this.source.items().find((i) => i.key === this.openKey);
  }
  finish() {
    clearInterval(this.timer);
    this.close();
  }
  handleInput(data) {
    const items = this.source.items();
    if (this.mode === "list") {
      if (matchesKey(data, "escape") || data === "q") return this.finish();
      if (matchesKey(data, "up")) this.selected = Math.max(0, this.selected - 1);
      else if (matchesKey(data, "down")) this.selected = Math.min(items.length - 1, this.selected + 1);
      else if ((matchesKey(data, "enter") || matchesKey(data, "right")) && items[this.selected]) this.open(items[this.selected].key);
      else if (data === "k") items[this.selected]?.stop?.run();
      this.tui.requestRender();
      return;
    }
    const page = Math.max(1, this.height() - 8);
    if (matchesKey(data, "escape") || matchesKey(data, "left") || data === "q") {
      if (this.openedDirectly) return this.finish();
      this.mode = "list";
    } else if (matchesKey(data, "up")) {
      this.following = false;
      this.top = Math.max(0, this.top - 1);
    } else if (matchesKey(data, "down")) {
      this.top += 1;
    } else if (matchesKey(data, "pageUp")) {
      this.following = false;
      this.top = Math.max(0, this.top - page);
    } else if (matchesKey(data, "pageDown") || data === " ") {
      this.top += page;
    } else if (data === "g" || matchesKey(data, "home")) {
      this.following = false;
      this.top = 0;
    } else if (data === "G" || matchesKey(data, "end") || data === "f") {
      this.following = data === "f" ? !this.following : true;
    } else if (data === "k") {
      this.current()?.stop?.run();
    }
    this.tui.requestRender();
  }
  render(width) {
    const th = this.theme;
    const inner = Math.max(10, width - 2);
    const pad = (s) => {
      const t = truncateToWidth(s, inner);
      return t + " ".repeat(Math.max(0, inner - visibleWidth(t)));
    };
    const row = (s) => th.fg("border", "\u2502") + pad(s) + th.fg("border", "\u2502");
    const rule = (title, left, right) => {
      const t = title ? ` ${title} ` : "";
      return th.fg("border", left + t + "\u2500".repeat(Math.max(0, inner - visibleWidth(t))) + right);
    };
    const H = this.height();
    const out = [];
    if (this.mode === "list") {
      const items = this.source.items();
      this.selected = Math.min(this.selected, Math.max(0, items.length - 1));
      out.push(rule(th.fg("accent", this.source.title), "\u256D", "\u256E"));
      if (items.length === 0) out.push(row(` ${th.fg("dim", this.source.empty)}`));
      const room = H - 4;
      const start = Math.max(0, Math.min(this.selected - Math.floor(room / 2), items.length - room));
      items.slice(start, start + room).forEach((item2, i) => {
        const sel = start + i === this.selected;
        out.push(row(`${sel ? th.fg("accent", " \u25B6 ") : "   "}${item2.line(th)}`));
      });
      out.push(rule("", "\u251C", "\u2524"));
      const stop2 = items[this.selected]?.stop?.label;
      out.push(row(th.fg("dim", ` \u2191\u2193 select \xB7 Enter open${stop2 ? ` \xB7 k ${stop2}` : ""} \xB7 Esc close`)));
      out.push(rule("", "\u2570", "\u256F"));
      return out;
    }
    const item = this.current();
    if (!item) {
      this.mode = "list";
      return this.render(width);
    }
    const header = item.header(th);
    const bodyRoom = Math.max(3, H - header.length - 5);
    const lines = item.body().flatMap((l) => wrapTextWithAnsi(cleanLine(l), inner - 1));
    const maxTop = Math.max(0, lines.length - bodyRoom);
    if (this.following) this.top = maxTop;
    this.top = Math.min(this.top, maxTop);
    if (!this.following && this.top === maxTop && maxTop > 0) {
      this.following = true;
    }
    out.push(rule(th.fg("accent", this.source.title), "\u256D", "\u256E"));
    for (const h of header) out.push(row(` ${h}`));
    out.push(rule("", "\u251C", "\u2524"));
    const visible = lines.slice(this.top, this.top + bodyRoom);
    for (const l of visible) out.push(row(` ${l}`));
    for (let i = visible.length; i < bodyRoom; i++) out.push(row(""));
    out.push(rule("", "\u251C", "\u2524"));
    const pos = lines.length ? `${this.top + 1}-${Math.min(lines.length, this.top + bodyRoom)}/${lines.length}` : "0/0";
    const follow = this.following ? th.fg("success", "following") : th.fg("dim", "paused (f/G to follow)");
    const stop = item.stop ? ` \xB7 k ${item.stop.label}` : "";
    out.push(row(th.fg("dim", ` ${pos} \xB7 `) + follow + th.fg("dim", ` \xB7 \u2191\u2193 PgUp PgDn g G${stop} \xB7 Esc back`)));
    out.push(rule("", "\u2570", "\u256F"));
    return out;
  }
  invalidate() {
  }
  dispose() {
    clearInterval(this.timer);
  }
};
async function openPanel(ctx, source, initialKey) {
  if (!ctx.hasUI || ctx.mode !== "tui") {
    const items = source.items();
    ctx.ui.notify(items.length ? items.map((i) => i.key).join("\n") : source.empty, "info");
    return;
  }
  await ctx.ui.custom((tui, theme, _kb, done) => new Panel(tui, theme, source, () => done(void 0), initialKey), {
    overlay: true,
    overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" }
  });
}

// src/proc.ts
import { spawn } from "node:child_process";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";
var isWindows = process.platform === "win32";
function spawnShell(command, opts) {
  const shell = getShellConfig(opts.shellPath);
  const transport = shell.commandTransport ?? "argv";
  const env = opts.env ?? process.env;
  const child = spawn(shell.shell, transport === "argv" ? [...shell.args, command] : shell.args, {
    cwd: opts.cwd,
    detached: !isWindows,
    env: transport === "env" ? { ...env, [SHELL_COMMAND_ENV_VAR]: command } : env,
    stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
    windowsHide: true
  });
  if (transport === "stdin") {
    child.stdin?.on("error", () => {
    });
    child.stdin?.end(command);
  }
  return child;
}
function killTree(pid, signal = "SIGTERM") {
  if (!pid) return;
  if (isWindows) {
    spawn("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }).once("error", () => {
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
    }
  }
}
function terminateTree(pid, graceMs = 3e3) {
  killTree(pid, "SIGTERM");
  if (pid && !isWindows) setTimeout(() => killTree(pid, "SIGKILL"), graceMs).unref();
}
function runCapture(command, opts) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child;
    try {
      child = spawnShell(command, opts);
    } catch (err) {
      resolve({ code: 127, stdout: "", stderr: String(err), timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, "SIGKILL");
    }, opts.timeoutMs);
    child.stdout?.on("data", (d) => {
      if (stdout.length < 4e6) stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d) => {
      if (stderr.length < 1e5) stderr += d.toString("utf8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr + String(err), timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}
function shellQuote(s) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
function fmtDuration(ms) {
  const s = Math.round(ms / 1e3);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

// src/monitor.ts
function loadConfigFile(path) {
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const list = Array.isArray(parsed) ? parsed : parsed?.monitors;
  if (!Array.isArray(list)) throw new Error(`${path}: expected an array or {"monitors": [...]}`);
  return list;
}
var Monitor = class {
  constructor(cfg, cwd, notifier) {
    this.cfg = cfg;
    this.cwd = cwd;
    this.notifier = notifier;
    this.whenRe = cfg.when ? new RegExp(cfg.when) : void 0;
  }
  cfg;
  cwd;
  notifier;
  lastAlertAt = 0;
  lastRunAt = 0;
  lastError;
  consecutiveErrors = 0;
  alerts = 0;
  /** Recent alerts sent to the model (newest last), for the /jobs panel. */
  history = [];
  pending = [];
  dropped = 0;
  flushTimer;
  stopped = false;
  whenRe;
  stop() {
    this.stopped = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
  }
  /** Queue event lines; they are sent in one batch, respecting the cooldown. */
  emit(lines) {
    if (this.stopped || lines.length === 0) return;
    for (const line of lines) {
      if (this.pending.length < 50) this.pending.push(line);
      else this.dropped++;
    }
    if (this.flushTimer) return;
    const cooldownMs = (this.cfg.cooldown ?? 10) * 1e3;
    const wait = Math.max(1500, this.lastAlertAt + cooldownMs - Date.now());
    this.flushTimer = setTimeout(() => this.flush(), wait);
  }
  flush() {
    this.flushTimer = void 0;
    if (this.stopped || this.pending.length === 0) return;
    let output = this.pending.join("\n");
    if (this.dropped) output += `
(+${this.dropped} more events dropped)`;
    this.pending = [];
    this.dropped = 0;
    output = truncateTail(output, { maxLines: 80, maxBytes: 6e3 }).content;
    const text = this.cfg.message ? this.cfg.message.replaceAll("{output}", output).replaceAll("{name}", this.cfg.name) : `[monitor ${this.cfg.name}] ${output}`;
    this.lastAlertAt = Date.now();
    this.alerts++;
    this.history.push({ at: this.lastAlertAt, text });
    if (this.history.length > 20) this.history.shift();
    this.notifier.alert({
      source: this.cfg.mode === "graph" ? "graph" : "monitor",
      title: `monitor ${this.cfg.name}`,
      text,
      details: { monitor: this.cfg.name }
    });
  }
  noteError(err) {
    this.consecutiveErrors++;
    this.lastError = err;
    this.notifier.refreshStatus();
    if (this.consecutiveErrors === 3) {
      this.emit([`monitor command keeps failing (3 runs in a row): ${err.slice(0, 500)}`]);
    }
  }
  noteOk() {
    this.consecutiveErrors = 0;
    this.lastError = void 0;
  }
  summary() {
    const age = this.lastRunAt ? `${fmtDuration(Date.now() - this.lastRunAt)} ago` : "not yet";
    const err = this.lastError ? ` ERROR: ${this.lastError.slice(0, 80)}` : "";
    return `${this.cfg.name} [${this.cfg.mode}] last run ${age}, ${this.alerts} alerts${err}
  $ ${this.cfg.command}`;
  }
};
var Polling = class extends Monitor {
  timer;
  running = false;
  first = true;
  start() {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), (this.cfg.interval ?? 30) * 1e3);
  }
  stop() {
    super.stop();
    if (this.timer) clearInterval(this.timer);
  }
  command() {
    return this.cfg.command;
  }
  async tick() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const timeoutMs = Math.max(60, this.cfg.interval ?? 30) * 1e3;
      const r = await runCapture(this.command(), { cwd: this.cwd, timeoutMs });
      if (this.stopped) return;
      this.lastRunAt = Date.now();
      if (r.code !== 0 || r.timedOut) {
        this.noteError(r.timedOut ? `timed out after ${timeoutMs / 1e3}s` : `exit ${r.code}: ${r.stderr.trim() || r.stdout.trim()}`);
        return;
      }
      this.noteOk();
      this.onOutput(r.stdout.trim());
      this.first = false;
    } finally {
      this.running = false;
    }
  }
};
var PollMonitor = class extends Polling {
  last;
  onOutput(output) {
    const prev = this.last;
    this.last = output;
    if (this.first && !this.cfg.alertOnStart) return;
    if (!this.first && output === prev) return;
    if (this.whenRe && !this.whenRe.test(output)) return;
    this.emit([output || "(empty output)"]);
  }
  describeState() {
    return this.last ?? "(no successful run yet)";
  }
};
var StreamMonitor = class extends Monitor {
  child;
  restarts = 0;
  recent = [];
  start() {
    if (this.stopped) return;
    const child = spawnShell(this.cfg.command, { cwd: this.cwd });
    this.child = child;
    this.lastRunAt = Date.now();
    const onLine = (line) => {
      this.recent.push(line);
      if (this.recent.length > 50) this.recent.shift();
      if (!this.whenRe || this.whenRe.test(line)) this.emit([line]);
    };
    if (child.stdout) createInterface({ input: child.stdout }).on("line", onLine);
    if (child.stderr) createInterface({ input: child.stderr }).on("line", onLine);
    child.once("error", (err) => this.noteError(String(err)));
    child.once("exit", (code) => {
      if (this.stopped) return;
      this.noteError(`stream command exited with code ${code}`);
      if (this.cfg.restart === false) return;
      const delay = Math.min(6e4, 2e3 * 2 ** Math.min(this.restarts++, 5));
      setTimeout(() => this.start(), delay).unref();
    });
  }
  stop() {
    super.stop();
    terminateTree(this.child?.pid);
  }
  describeState() {
    return this.recent.length ? this.recent.join("\n") : "(no output yet)";
  }
};
function asList(v) {
  return v === void 0 ? void 0 : Array.isArray(v) ? v : [v];
}
function getPath(obj, path) {
  let cur = obj;
  for (const key of path.split(".")) {
    if (cur === null || typeof cur !== "object") return void 0;
    cur = cur[key];
  }
  return cur;
}
function ruleLabel(r) {
  if (r.label) return r.label;
  if (r.removed) return "removed";
  const parts = [];
  if (r.from) parts.push(`${asList(r.from).join("|")} \u2192`);
  if (r.to) parts.push(`\u2192 ${asList(r.to).join("|")}`.replace("\u2192 \u2192 ", "\u2192 "));
  if (r.state) parts.push(`in ${asList(r.state).join("|")}`);
  if (r.stuckFor) parts.push(`for \u2265${fmtDuration(r.stuckFor * 1e3)}`);
  if (r.field) parts.push(`${r.field}${r.gt !== void 0 ? ` > ${r.gt}` : r.lt !== void 0 ? ` < ${r.lt}` : ` = ${r.eq}`}`);
  return parts.join(" ");
}
var GraphMonitor = class extends Polling {
  nodes = /* @__PURE__ */ new Map();
  /** When each node entered its current state. */
  stateSince = /* @__PURE__ */ new Map();
  issues = /* @__PURE__ */ new Map();
  /** node id -> muted until (ms). */
  acks = /* @__PURE__ */ new Map();
  ignoreRe;
  constructor(cfg, cwd, notifier) {
    super(cfg, cwd, notifier);
    this.ignoreRe = cfg.ignore ? new RegExp(cfg.ignore) : void 0;
    if (!cfg.rules?.length) throw new Error(`graph monitor ${cfg.name}: "rules" is required`);
  }
  command() {
    return this.cfg.transform ? `(${this.cfg.command}) | jq -c ${shellQuote(this.cfg.transform)}` : this.cfg.command;
  }
  parse(output) {
    const data = JSON.parse(output);
    const list = Array.isArray(data) ? data : data?.nodes ?? data?.items;
    if (!Array.isArray(list)) throw new Error("expected a JSON array of nodes (or {nodes: [...]}); use `transform` to reshape");
    const idKey = this.cfg.id ?? "id";
    const stateKey = this.cfg.state ?? "state";
    const edgeKey = this.cfg.edges ?? "deps";
    const nodes = [];
    for (const raw of list) {
      const id = String(getPath(raw, idKey) ?? "");
      if (!id || this.ignoreRe?.test(id)) continue;
      const deps = getPath(raw, edgeKey);
      nodes.push({
        id,
        state: String(getPath(raw, stateKey) ?? ""),
        deps: Array.isArray(deps) ? deps.map(String) : [],
        raw
      });
    }
    return nodes;
  }
  matches(rule, node, prev, active, now) {
    const to = asList(rule.to);
    const from = asList(rule.from);
    const inState = asList(rule.state);
    if (to) {
      if (!to.includes(node.state)) return false;
      if (from && !active && !(prev && from.includes(prev.state))) return false;
    }
    if (inState && !inState.includes(node.state)) return false;
    if (rule.stuckFor && now - (this.stateSince.get(node.id) ?? now) < rule.stuckFor * 1e3) return false;
    if (rule.field) {
      const v = getPath(node.raw, rule.field);
      if (rule.gt !== void 0 && !(Number(v) > rule.gt)) return false;
      if (rule.lt !== void 0 && !(Number(v) < rule.lt)) return false;
      if (rule.eq !== void 0 && v !== rule.eq) return false;
    }
    return Boolean(to || inState || rule.field);
  }
  nodeLine(node, prev) {
    const transition = prev && prev.state !== node.state ? `${prev.state} \u2192 ${node.state}` : node.state;
    const extras = (this.cfg.fields ?? []).map((f) => [f, getPath(node.raw, f)]).filter(([, v]) => v !== void 0 && v !== null && v !== "").map(([f, v]) => `${f}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");
    return `${node.id}: ${transition}${extras ? ` (${extras})` : ""}`;
  }
  /** All nodes downstream of `id` (nodes that list it, directly or transitively, in deps). */
  downstream(id) {
    const children = /* @__PURE__ */ new Map();
    for (const n of this.nodes.values()) {
      for (const d of n.deps) children.set(d, [...children.get(d) ?? [], n.id]);
    }
    const seen = /* @__PURE__ */ new Set();
    const queue = [...children.get(id) ?? []];
    while (queue.length) {
      const next = queue.shift();
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...children.get(next) ?? []);
    }
    return [...seen];
  }
  onOutput(output) {
    let nodes;
    try {
      nodes = this.parse(output);
    } catch (err) {
      this.noteError(`could not parse graph JSON: ${String(err)}`);
      return;
    }
    const now = Date.now();
    const prevNodes = this.nodes;
    const next = new Map(nodes.map((n) => [n.id, n]));
    for (const n of nodes) {
      const p = prevNodes.get(n.id);
      if (!p || p.state !== n.state) this.stateSince.set(n.id, now);
    }
    this.nodes = next;
    const rules = this.cfg.rules ?? [];
    const fresh = [];
    const cleared = [];
    const stillActive = /* @__PURE__ */ new Set();
    for (const node of nodes) {
      const prev = prevNodes.get(node.id);
      rules.forEach((rule, i) => {
        if (rule.removed) return;
        const key = `${node.id}#${i}`;
        if (this.matches(rule, node, prev, this.issues.has(key), now)) {
          stillActive.add(key);
          if (!this.issues.has(key)) {
            const issue = { key, nodeId: node.id, rule: ruleLabel(rule), since: now, text: this.nodeLine(node, prev) };
            this.issues.set(key, issue);
            fresh.push(issue);
          }
        }
      });
    }
    const removedRule = rules.findIndex((r) => r.removed);
    if (removedRule >= 0 && !this.first) {
      for (const [id, p] of prevNodes) {
        if (next.has(id)) continue;
        const key = `${id}#${removedRule}`;
        const issue = { key, nodeId: id, rule: "removed", since: now, text: `${id}: removed (was ${p.state})` };
        this.issues.set(key, issue);
        fresh.push(issue);
        stillActive.add(key);
      }
    }
    for (const [key, issue] of this.issues) {
      if (stillActive.has(key)) continue;
      if (issue.rule === "removed" && !next.has(issue.nodeId)) {
        stillActive.add(key);
        continue;
      }
      this.issues.delete(key);
      cleared.push(issue);
    }
    if (this.first && this.cfg.alertOnStart === false) return;
    const muted = (id) => (this.acks.get(id) ?? 0) > now;
    const report = fresh.filter((i) => !muted(i.nodeId));
    const recovered = this.cfg.recover === false ? [] : cleared.filter((i) => !muted(i.nodeId));
    if (report.length === 0 && recovered.length === 0) return;
    const issueNodes = new Set(report.map((i) => i.nodeId));
    const fallout = /* @__PURE__ */ new Map();
    for (const i of report) {
      const down = this.downstream(i.nodeId);
      fallout.set(i.nodeId, down);
    }
    const roots = report.filter((i) => ![...issueNodes].some((other) => other !== i.nodeId && fallout.get(other).includes(i.nodeId)));
    const lines = [];
    if (roots.length) {
      lines.push(`${roots.length} new issue(s)${this.first ? " (initial snapshot)" : ""}:`);
      for (const i of roots) {
        lines.push(`  \u2717 ${i.text}  [rule: ${i.rule}]`);
        const down = fallout.get(i.nodeId) ?? [];
        if (down.length) {
          const shown = down.slice(0, 12);
          lines.push(`      downstream affected: ${shown.join(", ")}${down.length > shown.length ? ` (+${down.length - shown.length})` : ""}`);
        }
      }
    }
    if (recovered.length) {
      lines.push("recovered:");
      for (const i of recovered) {
        const n = next.get(i.nodeId);
        lines.push(`  \u2713 ${i.nodeId}: ${n ? `now ${n.state}` : "gone"}  [was: ${i.rule}]`);
      }
    }
    lines.push(`(${this.issues.size} open issue(s) in total; graph_status {"name":"${this.cfg.name}"} for the full picture, graph_ack to mute a node while you fix it)`);
    this.emit(lines);
  }
  describeState() {
    const counts = /* @__PURE__ */ new Map();
    for (const n of this.nodes.values()) counts.set(n.state, (counts.get(n.state) ?? 0) + 1);
    const summary = [...counts].map(([s, c]) => `${s}: ${c}`).join(", ");
    const open = [...this.issues.values()].map((i) => `  \u2717 ${i.text} [${i.rule}, ${fmtDuration(Date.now() - i.since)}]`);
    return `${this.nodes.size} nodes (${summary || "none"})
Open issues: ${open.length ? `
${open.join("\n")}` : "none"}`;
  }
  describeNode(id) {
    const n = this.nodes.get(id);
    if (!n) return `No node "${id}" in the last snapshot.`;
    const ups = n.deps.map((d) => `${d} (${this.nodes.get(d)?.state ?? "?"})`);
    const downs = this.downstream(id).map((d) => `${d} (${this.nodes.get(d)?.state ?? "?"})`);
    const since = this.stateSince.get(id);
    return [
      `${id}: ${n.state}${since ? ` for ${fmtDuration(Date.now() - since)}` : ""}`,
      `upstream: ${ups.join(", ") || "none"}`,
      `downstream: ${downs.join(", ") || "none"}`,
      `raw: ${JSON.stringify(n.raw, null, 2).slice(0, 3e3)}`
    ].join("\n");
  }
};
var MonitorManager = class {
  constructor(pi, notifier) {
    this.pi = pi;
    this.notifier = notifier;
  }
  pi;
  notifier;
  monitors = /* @__PURE__ */ new Map();
  start(cfg, cwd) {
    if (!cfg.name || !cfg.command || !cfg.mode) throw new Error("monitor needs name, mode and command");
    this.stop(cfg.name);
    const dir = cfg.cwd ? join(cwd, cfg.cwd) : cwd;
    const m = cfg.mode === "poll" ? new PollMonitor(cfg, dir, this.notifier) : cfg.mode === "stream" ? new StreamMonitor(cfg, dir, this.notifier) : cfg.mode === "graph" ? new GraphMonitor(cfg, dir, this.notifier) : void 0;
    if (!m) throw new Error(`unknown mode "${cfg.mode}" (poll, stream or graph)`);
    this.monitors.set(cfg.name, m);
    m.start();
    this.notifier.refreshStatus();
    return m;
  }
  stop(name) {
    const m = this.monitors.get(name);
    if (!m) return false;
    m.stop();
    this.monitors.delete(name);
    this.notifier.refreshStatus();
    return true;
  }
  stopAll() {
    for (const name of [...this.monitors.keys()]) this.stop(name);
  }
  get(name) {
    return this.monitors.get(name);
  }
  list() {
    return [...this.monitors.values()];
  }
  /** Start monitors from the config files. Returns messages about problems. */
  loadFromConfig(ctx) {
    const problems = [];
    const files = [join(getAgentDir(), "monitors.json")];
    if (ctx.isProjectTrusted()) files.push(join(ctx.cwd, ".pi", "monitors.json"));
    const byName = /* @__PURE__ */ new Map();
    for (const file of files) {
      try {
        for (const cfg of loadConfigFile(file)) byName.set(cfg.name, cfg);
      } catch (err) {
        problems.push(String(err));
      }
    }
    for (const cfg of byName.values()) {
      if (cfg.enabled === false) continue;
      try {
        this.start(cfg, ctx.cwd);
      } catch (err) {
        problems.push(`${cfg.name}: ${String(err)}`);
      }
    }
    return problems;
  }
  register() {
    const pi = this.pi;
    const text = (t) => ({ content: [{ type: "text", text: t }], details: void 0 });
    pi.registerTool({
      name: "monitor_start",
      label: "Start monitor",
      description: "Watch something and get woken up when it changes, instead of polling yourself. mode=poll runs `command` every `interval` seconds and messages you when the output changes (and matches `when`). mode=stream runs a long-lived command (tail -F, kubectl get -w, gh run watch) and messages you with each output line matching `when`. mode=graph runs a command that prints JSON graph nodes and messages you when nodes hit `rules` (see /monitors help).",
      promptSnippet: "Start a monitor that messages you when a command's output changes or a log line appears",
      promptGuidelines: [
        "Use monitor_start instead of sleep loops when you need to wait for an external condition (CI, deploys, logs, queues)."
      ],
      parameters: Type.Object({
        name: Type.String({ description: "Unique name; starting an existing name replaces it" }),
        mode: StringEnum(["poll", "stream", "graph"]),
        command: Type.String({ description: "Shell command" }),
        interval: Type.Optional(Type.Number({ description: "poll/graph: seconds between runs (default 30)" })),
        when: Type.Optional(Type.String({ description: "Regex filter: only alert on matching output/lines" })),
        message: Type.Optional(Type.String({ description: "Alert template; {output} is replaced with the output" })),
        cooldown: Type.Optional(Type.Number({ description: "Minimum seconds between alerts (default 10)" })),
        rules: Type.Optional(
          Type.Array(Type.Record(Type.String(), Type.Unknown()), {
            description: 'graph: rules such as {"to":"failed"}, {"state":"pending","stuckFor":600}, {"field":"retries","gt":3}'
          })
        ),
        transform: Type.Optional(Type.String({ description: "graph: jq expression producing an array of nodes" })),
        fields: Type.Optional(Type.Array(Type.String(), { description: "graph: node fields to include in alerts" }))
      }),
      execute: async (_id, input, _signal, _onUpdate, ctx) => {
        const m = this.start({ ...input }, ctx.cwd);
        return text(`Monitor "${m.cfg.name}" started (${m.cfg.mode}). You will be messaged when it fires; stop it with monitor_stop.`);
      }
    });
    pi.registerTool({
      name: "monitor_stop",
      label: "Stop monitor",
      description: "Stop a monitor by name.",
      parameters: Type.Object({ name: Type.String() }),
      execute: async (_id, input) => text(this.stop(input.name) ? `Stopped ${input.name}.` : `No monitor "${input.name}".`)
    });
    pi.registerTool({
      name: "monitor_list",
      label: "List monitors",
      description: "List running monitors with their last run, alert count and errors.",
      parameters: Type.Object({}),
      execute: async () => text(this.list().map((m) => m.summary()).join("\n") || "No monitors running.")
    });
    pi.registerTool({
      name: "graph_status",
      label: "Graph status",
      description: "Current snapshot of a graph monitor: node counts and open issues, or one node with its state, upstream, downstream and raw data.",
      parameters: Type.Object({
        name: Type.String({ description: "Graph monitor name" }),
        node: Type.Optional(Type.String({ description: "Node id for details" }))
      }),
      execute: async (_id, input) => {
        const m = this.get(input.name);
        if (!(m instanceof GraphMonitor)) throw new Error(`No graph monitor "${input.name}"`);
        return text(input.node ? m.describeNode(input.node) : m.describeState());
      }
    });
    pi.registerTool({
      name: "graph_ack",
      label: "Mute graph node",
      description: "Mute alerts for a graph node for some minutes, e.g. while you are fixing it, so its changes do not interrupt you.",
      parameters: Type.Object({
        name: Type.String({ description: "Graph monitor name" }),
        node: Type.String(),
        minutes: Type.Optional(Type.Number({ description: "Default 30" }))
      }),
      execute: async (_id, input) => {
        const m = this.get(input.name);
        if (!(m instanceof GraphMonitor)) throw new Error(`No graph monitor "${input.name}"`);
        const minutes = input.minutes ?? 30;
        m.acks.set(input.node, Date.now() + minutes * 6e4);
        return text(`Muted ${input.node} for ${minutes} min.`);
      }
    });
    const panelSource = {
      title: "Monitors",
      empty: "No monitors running. Add ~/.pi/agent/monitors.json or ask the model to start one.",
      items: () => this.list().map(
        (m) => ({
          key: m.cfg.name,
          follow: false,
          line: (th) => {
            const last = m.lastRunAt ? `${fmtDuration(Date.now() - m.lastRunAt)} ago` : "pending";
            const state = m.lastError ? th.fg("error", "failing") : th.fg("success", "ok     ");
            return `${th.fg("accent", m.cfg.name.padEnd(16))} ${m.cfg.mode.padEnd(6)} ${state} ${String(m.alerts).padStart(3)} alerts  last run ${last}`;
          },
          header: (th) => [
            `${th.fg("accent", m.cfg.name)}  ${m.cfg.mode}${m.cfg.interval ? ` every ${m.cfg.interval}s` : ""}  ${m.alerts} alerts${m.lastError ? `  ${th.fg("error", `error: ${m.lastError.slice(0, 120)}`)}` : ""}`,
            `${th.fg("dim", "$")} ${m.cfg.command}${m.cfg.when ? th.fg("dim", `   when /${m.cfg.when}/`) : ""}`
          ],
          body: () => {
            const lines = ["\u2500\u2500 current state \u2500\u2500", ...m.describeState().split("\n"), "", "\u2500\u2500 alerts sent to the model (newest first) \u2500\u2500"];
            if (!m.history.length) lines.push("(none yet)");
            for (const h of [...m.history].reverse()) {
              lines.push(`${new Date(h.at).toLocaleTimeString()}`, ...h.text.split("\n").map((l) => `  ${l}`), "");
            }
            return lines;
          },
          stop: { label: "stop", run: () => this.stop(m.cfg.name) }
        })
      )
    };
    pi.registerCommand("monitors", {
      description: "Monitors panel; `/monitors <name>`, `/monitors reload` (re-read monitors.json), `/monitors stop <name>`",
      getArgumentCompletions: (prefix) => {
        const opts = ["reload", "stop", ...this.list().map((m) => m.cfg.name)].map((v) => ({ value: v, label: v }));
        const hits = opts.filter((o) => o.value.startsWith(prefix));
        return hits.length ? hits : null;
      },
      handler: async (args, ctx) => {
        const [verb, name] = args.trim().split(/\s+/).filter(Boolean);
        if (verb === "reload") {
          this.stopAll();
          const problems = this.loadFromConfig(ctx);
          ctx.ui.notify(`Monitors: ${this.list().length} running${problems.length ? `
${problems.join("\n")}` : ""}`, problems.length ? "warning" : "info");
          return;
        }
        if (verb === "stop" && name) {
          ctx.ui.notify(this.stop(name) ? `Stopped ${name}` : `No monitor ${name}`, "info");
          return;
        }
        if (verb && !this.get(verb)) {
          ctx.ui.notify(`No monitor ${verb}`, "warning");
          return;
        }
        await openPanel(ctx, panelSource, verb);
      }
    });
  }
};

// src/notify.ts
var MESSAGE_TYPE = "btankasa-extensions";
var Notifier = class {
  constructor(pi, deliverAs = process.env.BTANKASA_DELIVER || "steer") {
    this.pi = pi;
    this.deliverAs = deliverAs;
  }
  pi;
  deliverAs;
  ctx;
  active = false;
  statusParts = /* @__PURE__ */ new Map();
  bind(ctx) {
    this.ctx = ctx;
    this.active = true;
    this.refreshStatus();
  }
  unbind() {
    this.active = false;
    if (this.ctx?.hasUI) {
      for (const key of this.statusParts.keys()) this.ctx.ui.setStatus(key, void 0);
    }
    this.ctx = void 0;
  }
  get context() {
    return this.ctx;
  }
  /** Register a footer status provider, e.g. "⏳ 2 jobs". */
  addStatus(key, fn) {
    this.statusParts.set(key, fn);
  }
  refreshStatus() {
    if (!this.active || !this.ctx?.hasUI) return;
    for (const [key, fn] of this.statusParts) this.ctx.ui.setStatus(key, fn());
  }
  alert(alert) {
    if (!this.active) return;
    try {
      this.pi.sendMessage(
        {
          customType: MESSAGE_TYPE,
          content: alert.text,
          display: true,
          details: { source: alert.source, title: alert.title, ...alert.details }
        },
        { triggerTurn: true, deliverAs: this.deliverAs }
      );
    } catch (err) {
      this.ctx?.ui.notify(`btankasa-extensions: could not deliver alert: ${String(err)}`, "warning");
    }
  }
};

// src/ext/monitors.ts
function monitorsExtension(pi) {
  if (process.env.BTANKASA_SUBAGENT === "1") return;
  const notifier = new Notifier(pi);
  const monitors = new MonitorManager(pi, notifier);
  notifier.addStatus("btankasa-extensions-monitors", () => {
    const list = monitors.list();
    if (!list.length) return void 0;
    const failing = list.filter((m) => m.lastError).length;
    return `\u{1F441} ${list.length} monitor${list.length > 1 ? "s" : ""}${failing ? ` (${failing} failing)` : ""}`;
  });
  monitors.register();
  pi.on("session_start", async (_event, ctx) => {
    notifier.bind(ctx);
    const problems = monitors.loadFromConfig(ctx);
    if (problems.length && ctx.hasUI) ctx.ui.notify(`btankasa-extensions monitors:
${problems.join("\n")}`, "warning");
  });
  pi.on("before_agent_start", async (event) => {
    const list = monitors.list();
    const sections = event.systemPromptOptions.sections;
    if (!list.length) {
      delete sections.monitors;
      return;
    }
    sections.monitors = [
      "Monitors are watching these for you and will message you when they fire; do not poll them yourself. monitor_list / graph_status show details, monitor_stop stops one.",
      ...list.map((m) => `- ${m.cfg.name} (${m.cfg.mode}${m.cfg.interval ? `, every ${m.cfg.interval}s` : ""}): ${m.cfg.command}${m.cfg.when ? `  [alerts on /${m.cfg.when}/]` : ""}`)
    ].join("\n");
  });
  pi.on("session_shutdown", async () => {
    monitors.stopAll();
    notifier.unbind();
  });
}
export {
  monitorsExtension as default
};
