/**
 * Monitors: watch something outside pi and wake the model when it matters.
 *
 *   poll   run a command every `interval` s; alert when its output changes (and matches `when`)
 *   stream run a long-lived command; each output line (matching `when`) is an event
 *   graph  run a command every `interval` s that prints graph nodes as JSON; compare snapshots
 *          node by node, apply `rules`, alert on new issues (grouped by root cause) and recoveries
 *
 * Monitors come from ~/.pi/agent/monitors.json and, for trusted projects, .pi/monitors.json, and
 * start at session_start. The model can also start and stop them with tools.
 */
import { type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, getAgentDir, truncateTail } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Notifier } from "./notify.ts";
import { openPanel, type PanelItem, type PanelSource } from "./panel.ts";
import { fmtDuration, runCapture, shellQuote, spawnShell, terminateTree } from "./proc.ts";

// ---------------------------------------------------------------------------------------------
// Config

export interface GraphRule {
	/** Name shown in alerts. Default: generated from the rule. */
	label?: string;
	/** Node entered one of these states. */
	to?: string | string[];
	/** ...coming from one of these states (only with `to`). */
	from?: string | string[];
	/** Node is in one of these states (use with stuckFor or a field test). */
	state?: string | string[];
	/** ...for at least this many seconds. */
	stuckFor?: number;
	/** Field test on the node object (dot path). */
	field?: string;
	gt?: number;
	lt?: number;
	eq?: string | number | boolean;
	/** Node vanished from the snapshot. */
	removed?: boolean;
}

export interface MonitorConfig {
	name: string;
	mode: "poll" | "stream" | "graph";
	command: string;
	cwd?: string;
	/** poll/graph: seconds between runs. Default 30. */
	interval?: number;
	/** Regex. poll: alert only when the new output matches. stream: only matching lines. */
	when?: string;
	/** Alert template. {output} = output / event lines, {name} = monitor name. */
	message?: string;
	/** Minimum seconds between alerts. Default 10. */
	cooldown?: number;
	/** Alert on the first run too. Default false for poll, true for graph. */
	alertOnStart?: boolean;
	/** stream: restart the command when it exits. Default true. */
	restart?: boolean;
	enabled?: boolean;

	// graph mode
	/** jq expression to reshape the command's JSON into an array of nodes. */
	transform?: string;
	/** Field names in each node. Defaults: id, state, deps. */
	id?: string;
	state?: string;
	/** Field holding upstream node ids (array). Used to group downstream fallout under its root cause. */
	edges?: string;
	/** Extra node fields to include in alerts, e.g. ["error", "owner"]. */
	fields?: string[];
	rules?: GraphRule[];
	/** Regex of node ids to ignore. */
	ignore?: string;
	/** Also tell the model when an issue clears. Default true. */
	recover?: boolean;
}

function loadConfigFile(path: string): MonitorConfig[] {
	if (!existsSync(path)) return [];
	const parsed = JSON.parse(readFileSync(path, "utf8"));
	const list: unknown = Array.isArray(parsed) ? parsed : parsed?.monitors;
	if (!Array.isArray(list)) throw new Error(`${path}: expected an array or {"monitors": [...]}`);
	return list as MonitorConfig[];
}

// ---------------------------------------------------------------------------------------------
// Base

abstract class Monitor {
	lastAlertAt = 0;
	lastRunAt = 0;
	lastError: string | undefined;
	consecutiveErrors = 0;
	alerts = 0;
	/** Recent alerts sent to the model (newest last), for the /jobs panel. */
	history: { at: number; text: string }[] = [];
	private pending: string[] = [];
	private dropped = 0;
	private flushTimer: NodeJS.Timeout | undefined;
	protected stopped = false;
	protected whenRe: RegExp | undefined;

	constructor(
		readonly cfg: MonitorConfig,
		protected cwd: string,
		protected notifier: Notifier,
	) {
		this.whenRe = cfg.when ? new RegExp(cfg.when) : undefined;
	}

	abstract start(): void;
	abstract describeState(): string;

	stop(): void {
		this.stopped = true;
		if (this.flushTimer) clearTimeout(this.flushTimer);
	}

	/** Queue event lines; they are sent in one batch, respecting the cooldown. */
	protected emit(lines: string[]): void {
		if (this.stopped || lines.length === 0) return;
		for (const line of lines) {
			if (this.pending.length < 50) this.pending.push(line);
			else this.dropped++;
		}
		if (this.flushTimer) return;
		const cooldownMs = (this.cfg.cooldown ?? 10) * 1000;
		const wait = Math.max(1500, this.lastAlertAt + cooldownMs - Date.now());
		this.flushTimer = setTimeout(() => this.flush(), wait);
	}

	private flush(): void {
		this.flushTimer = undefined;
		if (this.stopped || this.pending.length === 0) return;
		let output = this.pending.join("\n");
		if (this.dropped) output += `\n(+${this.dropped} more events dropped)`;
		this.pending = [];
		this.dropped = 0;
		output = truncateTail(output, { maxLines: 80, maxBytes: 6000 }).content;
		const text = this.cfg.message
			? this.cfg.message.replaceAll("{output}", output).replaceAll("{name}", this.cfg.name)
			: `[monitor ${this.cfg.name}] ${output}`;
		this.lastAlertAt = Date.now();
		this.alerts++;
		this.history.push({ at: this.lastAlertAt, text });
		if (this.history.length > 20) this.history.shift();
		this.notifier.alert({
			source: this.cfg.mode === "graph" ? "graph" : "monitor",
			title: `monitor ${this.cfg.name}`,
			text,
			details: { monitor: this.cfg.name },
		});
	}

	protected noteError(err: string): void {
		this.consecutiveErrors++;
		this.lastError = err;
		this.notifier.refreshStatus();
		// Tell the model once, on the third failure in a row, not on every run.
		if (this.consecutiveErrors === 3) {
			this.emit([`monitor command keeps failing (3 runs in a row): ${err.slice(0, 500)}`]);
		}
	}

	protected noteOk(): void {
		this.consecutiveErrors = 0;
		this.lastError = undefined;
	}

	summary(): string {
		const age = this.lastRunAt ? `${fmtDuration(Date.now() - this.lastRunAt)} ago` : "not yet";
		const err = this.lastError ? ` ERROR: ${this.lastError.slice(0, 80)}` : "";
		return `${this.cfg.name} [${this.cfg.mode}] last run ${age}, ${this.alerts} alerts${err}\n  $ ${this.cfg.command}`;
	}
}

// ---------------------------------------------------------------------------------------------
// poll

abstract class Polling extends Monitor {
	private timer: NodeJS.Timeout | undefined;
	private running = false;
	protected first = true;

	start(): void {
		void this.tick();
		this.timer = setInterval(() => void this.tick(), (this.cfg.interval ?? 30) * 1000);
	}

	stop(): void {
		super.stop();
		if (this.timer) clearInterval(this.timer);
	}

	protected command(): string {
		return this.cfg.command;
	}

	private async tick(): Promise<void> {
		if (this.running || this.stopped) return; // never overlap runs
		this.running = true;
		try {
			const timeoutMs = Math.max(60, this.cfg.interval ?? 30) * 1000;
			const r = await runCapture(this.command(), { cwd: this.cwd, timeoutMs });
			if (this.stopped) return;
			this.lastRunAt = Date.now();
			if (r.code !== 0 || r.timedOut) {
				this.noteError(r.timedOut ? `timed out after ${timeoutMs / 1000}s` : `exit ${r.code}: ${r.stderr.trim() || r.stdout.trim()}`);
				return;
			}
			this.noteOk();
			this.onOutput(r.stdout.trim());
			this.first = false;
		} finally {
			this.running = false;
		}
	}

	protected abstract onOutput(output: string): void;
}

class PollMonitor extends Polling {
	private last: string | undefined;

	protected onOutput(output: string): void {
		const prev = this.last;
		this.last = output;
		if (this.first && !this.cfg.alertOnStart) return;
		if (!this.first && output === prev) return;
		if (this.whenRe && !this.whenRe.test(output)) return;
		this.emit([output || "(empty output)"]);
	}

	describeState(): string {
		return this.last ?? "(no successful run yet)";
	}
}

// ---------------------------------------------------------------------------------------------
// stream

class StreamMonitor extends Monitor {
	private child: ChildProcess | undefined;
	private restarts = 0;
	private recent: string[] = [];

	start(): void {
		if (this.stopped) return;
		const child = spawnShell(this.cfg.command, { cwd: this.cwd });
		this.child = child;
		this.lastRunAt = Date.now();
		const onLine = (line: string) => {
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
			// Back off: 2s, 4s, 8s ... capped at 60s.
			const delay = Math.min(60_000, 2000 * 2 ** Math.min(this.restarts++, 5));
			setTimeout(() => this.start(), delay).unref();
		});
	}

	stop(): void {
		super.stop();
		terminateTree(this.child?.pid);
	}

	describeState(): string {
		return this.recent.length ? this.recent.join("\n") : "(no output yet)";
	}
}

// ---------------------------------------------------------------------------------------------
// graph

interface GraphNode {
	id: string;
	state: string;
	deps: string[];
	raw: Record<string, unknown>;
}

interface Issue {
	key: string;
	nodeId: string;
	rule: string;
	since: number;
	text: string;
}

function asList(v: string | string[] | undefined): string[] | undefined {
	return v === undefined ? undefined : Array.isArray(v) ? v : [v];
}

function getPath(obj: unknown, path: string): unknown {
	let cur: unknown = obj;
	for (const key of path.split(".")) {
		if (cur === null || typeof cur !== "object") return undefined;
		cur = (cur as Record<string, unknown>)[key];
	}
	return cur;
}

function ruleLabel(r: GraphRule): string {
	if (r.label) return r.label;
	if (r.removed) return "removed";
	const parts: string[] = [];
	if (r.from) parts.push(`${asList(r.from)!.join("|")} →`);
	if (r.to) parts.push(`→ ${asList(r.to)!.join("|")}`.replace("→ → ", "→ "));
	if (r.state) parts.push(`in ${asList(r.state)!.join("|")}`);
	if (r.stuckFor) parts.push(`for ≥${fmtDuration(r.stuckFor * 1000)}`);
	if (r.field) parts.push(`${r.field}${r.gt !== undefined ? ` > ${r.gt}` : r.lt !== undefined ? ` < ${r.lt}` : ` = ${r.eq}`}`);
	return parts.join(" ");
}

class GraphMonitor extends Polling {
	nodes = new Map<string, GraphNode>();
	/** When each node entered its current state. */
	private stateSince = new Map<string, number>();
	issues = new Map<string, Issue>();
	/** node id -> muted until (ms). */
	acks = new Map<string, number>();
	private ignoreRe: RegExp | undefined;

	constructor(cfg: MonitorConfig, cwd: string, notifier: Notifier) {
		super(cfg, cwd, notifier);
		this.ignoreRe = cfg.ignore ? new RegExp(cfg.ignore) : undefined;
		if (!cfg.rules?.length) throw new Error(`graph monitor ${cfg.name}: "rules" is required`);
	}

	protected command(): string {
		return this.cfg.transform ? `(${this.cfg.command}) | jq -c ${shellQuote(this.cfg.transform)}` : this.cfg.command;
	}

	private parse(output: string): GraphNode[] {
		const data = JSON.parse(output);
		const list: unknown = Array.isArray(data) ? data : (data?.nodes ?? data?.items);
		if (!Array.isArray(list)) throw new Error("expected a JSON array of nodes (or {nodes: [...]}); use `transform` to reshape");
		const idKey = this.cfg.id ?? "id";
		const stateKey = this.cfg.state ?? "state";
		const edgeKey = this.cfg.edges ?? "deps";
		const nodes: GraphNode[] = [];
		for (const raw of list as Record<string, unknown>[]) {
			const id = String(getPath(raw, idKey) ?? "");
			if (!id || this.ignoreRe?.test(id)) continue;
			const deps = getPath(raw, edgeKey);
			nodes.push({
				id,
				state: String(getPath(raw, stateKey) ?? ""),
				deps: Array.isArray(deps) ? deps.map(String) : [],
				raw,
			});
		}
		return nodes;
	}

	private matches(rule: GraphRule, node: GraphNode, prev: GraphNode | undefined, active: boolean, now: number): boolean {
		const to = asList(rule.to);
		const from = asList(rule.from);
		const inState = asList(rule.state);
		if (to) {
			if (!to.includes(node.state)) return false;
			// An issue stays active while the node stays in a `to` state; a new one needs the transition.
			if (from && !active && !(prev && from.includes(prev.state))) return false;
		}
		if (inState && !inState.includes(node.state)) return false;
		if (rule.stuckFor && now - (this.stateSince.get(node.id) ?? now) < rule.stuckFor * 1000) return false;
		if (rule.field) {
			const v = getPath(node.raw, rule.field);
			if (rule.gt !== undefined && !(Number(v) > rule.gt)) return false;
			if (rule.lt !== undefined && !(Number(v) < rule.lt)) return false;
			if (rule.eq !== undefined && v !== rule.eq) return false;
		}
		return Boolean(to || inState || rule.field);
	}

	private nodeLine(node: GraphNode, prev: GraphNode | undefined): string {
		const transition = prev && prev.state !== node.state ? `${prev.state} → ${node.state}` : node.state;
		const extras = (this.cfg.fields ?? [])
			.map((f) => [f, getPath(node.raw, f)] as const)
			.filter(([, v]) => v !== undefined && v !== null && v !== "")
			.map(([f, v]) => `${f}=${typeof v === "string" ? v : JSON.stringify(v)}`)
			.join(", ");
		return `${node.id}: ${transition}${extras ? ` (${extras})` : ""}`;
	}

	/** All nodes downstream of `id` (nodes that list it, directly or transitively, in deps). */
	downstream(id: string): string[] {
		const children = new Map<string, string[]>();
		for (const n of this.nodes.values()) {
			for (const d of n.deps) children.set(d, [...(children.get(d) ?? []), n.id]);
		}
		const seen = new Set<string>();
		const queue = [...(children.get(id) ?? [])];
		while (queue.length) {
			const next = queue.shift()!;
			if (seen.has(next)) continue;
			seen.add(next);
			queue.push(...(children.get(next) ?? []));
		}
		return [...seen];
	}

	protected onOutput(output: string): void {
		let nodes: GraphNode[];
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
		const fresh: Issue[] = [];
		const cleared: Issue[] = [];
		const stillActive = new Set<string>();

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
		// Removed nodes.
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

		const muted = (id: string) => (this.acks.get(id) ?? 0) > now;
		const report = fresh.filter((i) => !muted(i.nodeId));
		const recovered = this.cfg.recover === false ? [] : cleared.filter((i) => !muted(i.nodeId));
		if (report.length === 0 && recovered.length === 0) return;

		// Group: an issue whose node is downstream of another new issue is fallout, not a root cause.
		const issueNodes = new Set(report.map((i) => i.nodeId));
		const fallout = new Map<string, string[]>();
		for (const i of report) {
			const down = this.downstream(i.nodeId);
			fallout.set(i.nodeId, down);
		}
		const roots = report.filter((i) => ![...issueNodes].some((other) => other !== i.nodeId && fallout.get(other)!.includes(i.nodeId)));

		const lines: string[] = [];
		if (roots.length) {
			lines.push(`${roots.length} new issue(s)${this.first ? " (initial snapshot)" : ""}:`);
			for (const i of roots) {
				lines.push(`  ✗ ${i.text}  [rule: ${i.rule}]`);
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
				lines.push(`  ✓ ${i.nodeId}: ${n ? `now ${n.state}` : "gone"}  [was: ${i.rule}]`);
			}
		}
		lines.push(`(${this.issues.size} open issue(s) in total; graph_status {"name":"${this.cfg.name}"} for the full picture, graph_ack to mute a node while you fix it)`);
		this.emit(lines);
	}

	describeState(): string {
		const counts = new Map<string, number>();
		for (const n of this.nodes.values()) counts.set(n.state, (counts.get(n.state) ?? 0) + 1);
		const summary = [...counts].map(([s, c]) => `${s}: ${c}`).join(", ");
		const open = [...this.issues.values()].map((i) => `  ✗ ${i.text} [${i.rule}, ${fmtDuration(Date.now() - i.since)}]`);
		return `${this.nodes.size} nodes (${summary || "none"})\nOpen issues: ${open.length ? `\n${open.join("\n")}` : "none"}`;
	}

	describeNode(id: string): string {
		const n = this.nodes.get(id);
		if (!n) return `No node "${id}" in the last snapshot.`;
		const ups = n.deps.map((d) => `${d} (${this.nodes.get(d)?.state ?? "?"})`);
		const downs = this.downstream(id).map((d) => `${d} (${this.nodes.get(d)?.state ?? "?"})`);
		const since = this.stateSince.get(id);
		return [
			`${id}: ${n.state}${since ? ` for ${fmtDuration(Date.now() - since)}` : ""}`,
			`upstream: ${ups.join(", ") || "none"}`,
			`downstream: ${downs.join(", ") || "none"}`,
			`raw: ${JSON.stringify(n.raw, null, 2).slice(0, 3000)}`,
		].join("\n");
	}
}

// ---------------------------------------------------------------------------------------------
// Manager + tools

export class MonitorManager {
	private monitors = new Map<string, Monitor>();

	constructor(
		private pi: ExtensionAPI,
		private notifier: Notifier,
	) {}

	start(cfg: MonitorConfig, cwd: string): Monitor {
		if (!cfg.name || !cfg.command || !cfg.mode) throw new Error("monitor needs name, mode and command");
		this.stop(cfg.name);
		const dir = cfg.cwd ? join(cwd, cfg.cwd) : cwd;
		const m =
			cfg.mode === "poll"
				? new PollMonitor(cfg, dir, this.notifier)
				: cfg.mode === "stream"
					? new StreamMonitor(cfg, dir, this.notifier)
					: cfg.mode === "graph"
						? new GraphMonitor(cfg, dir, this.notifier)
						: undefined;
		if (!m) throw new Error(`unknown mode "${cfg.mode}" (poll, stream or graph)`);
		this.monitors.set(cfg.name, m);
		m.start();
		this.notifier.refreshStatus();
		return m;
	}

	stop(name: string): boolean {
		const m = this.monitors.get(name);
		if (!m) return false;
		m.stop();
		this.monitors.delete(name);
		this.notifier.refreshStatus();
		return true;
	}

	stopAll(): void {
		for (const name of [...this.monitors.keys()]) this.stop(name);
	}

	get(name: string): Monitor | undefined {
		return this.monitors.get(name);
	}

	list(): Monitor[] {
		return [...this.monitors.values()];
	}

	/** Start monitors from the config files. Returns messages about problems. */
	loadFromConfig(ctx: ExtensionContext): string[] {
		const problems: string[] = [];
		const files = [join(getAgentDir(), "monitors.json")];
		if (ctx.isProjectTrusted()) files.push(join(ctx.cwd, ".pi", "monitors.json"));
		const byName = new Map<string, MonitorConfig>();
		for (const file of files) {
			try {
				for (const cfg of loadConfigFile(file)) byName.set(cfg.name, cfg); // project overrides global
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

	register(): void {
		const pi = this.pi;
		const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });

		pi.registerTool({
			name: "monitor_start",
			label: "Start monitor",
			description:
				"Watch something and get woken up when it changes, instead of polling yourself. " +
				"mode=poll runs `command` every `interval` seconds and messages you when the output changes (and matches `when`). " +
				"mode=stream runs a long-lived command (tail -F, kubectl get -w, gh run watch) and messages you with each output line matching `when`. " +
				"mode=graph runs a command that prints JSON graph nodes and messages you when nodes hit `rules` (see /monitors help).",
			promptSnippet: "Start a monitor that messages you when a command's output changes or a log line appears",
			promptGuidelines: [
				"Use monitor_start instead of sleep loops when you need to wait for an external condition (CI, deploys, logs, queues).",
			],
			parameters: Type.Object({
				name: Type.String({ description: "Unique name; starting an existing name replaces it" }),
				mode: StringEnum(["poll", "stream", "graph"] as const),
				command: Type.String({ description: "Shell command" }),
				interval: Type.Optional(Type.Number({ description: "poll/graph: seconds between runs (default 30)" })),
				when: Type.Optional(Type.String({ description: "Regex filter: only alert on matching output/lines" })),
				message: Type.Optional(Type.String({ description: "Alert template; {output} is replaced with the output" })),
				cooldown: Type.Optional(Type.Number({ description: "Minimum seconds between alerts (default 10)" })),
				rules: Type.Optional(
					Type.Array(Type.Record(Type.String(), Type.Unknown()), {
						description: 'graph: rules such as {"to":"failed"}, {"state":"pending","stuckFor":600}, {"field":"retries","gt":3}',
					}),
				),
				transform: Type.Optional(Type.String({ description: "graph: jq expression producing an array of nodes" })),
				fields: Type.Optional(Type.Array(Type.String(), { description: "graph: node fields to include in alerts" })),
			}),
			execute: async (_id, input, _signal, _onUpdate, ctx) => {
				const m = this.start({ ...(input as unknown as MonitorConfig) }, ctx.cwd);
				return text(`Monitor "${m.cfg.name}" started (${m.cfg.mode}). You will be messaged when it fires; stop it with monitor_stop.`);
			},
		});

		pi.registerTool({
			name: "monitor_stop",
			label: "Stop monitor",
			description: "Stop a monitor by name.",
			parameters: Type.Object({ name: Type.String() }),
			execute: async (_id, input) => text(this.stop(input.name) ? `Stopped ${input.name}.` : `No monitor "${input.name}".`),
		});

		pi.registerTool({
			name: "monitor_list",
			label: "List monitors",
			description: "List running monitors with their last run, alert count and errors.",
			parameters: Type.Object({}),
			execute: async () => text(this.list().map((m) => m.summary()).join("\n") || "No monitors running."),
		});

		pi.registerTool({
			name: "graph_status",
			label: "Graph status",
			description:
				"Current snapshot of a graph monitor: node counts and open issues, or one node with its state, upstream, downstream and raw data.",
			parameters: Type.Object({
				name: Type.String({ description: "Graph monitor name" }),
				node: Type.Optional(Type.String({ description: "Node id for details" })),
			}),
			execute: async (_id, input) => {
				const m = this.get(input.name);
				if (!(m instanceof GraphMonitor)) throw new Error(`No graph monitor "${input.name}"`);
				return text(input.node ? m.describeNode(input.node) : m.describeState());
			},
		});

		pi.registerTool({
			name: "graph_ack",
			label: "Mute graph node",
			description: "Mute alerts for a graph node for some minutes, e.g. while you are fixing it, so its changes do not interrupt you.",
			parameters: Type.Object({
				name: Type.String({ description: "Graph monitor name" }),
				node: Type.String(),
				minutes: Type.Optional(Type.Number({ description: "Default 30" })),
			}),
			execute: async (_id, input) => {
				const m = this.get(input.name);
				if (!(m instanceof GraphMonitor)) throw new Error(`No graph monitor "${input.name}"`);
				const minutes = input.minutes ?? 30;
				m.acks.set(input.node, Date.now() + minutes * 60_000);
				return text(`Muted ${input.node} for ${minutes} min.`);
			},
		});

		const panelSource: PanelSource = {
			title: "Monitors",
			empty: "No monitors running. Add ~/.pi/agent/monitors.json or ask the model to start one.",
			items: () =>
				this.list().map(
					(m): PanelItem => ({
						key: m.cfg.name,
						follow: false,
						line: (th) => {
							const last = m.lastRunAt ? `${fmtDuration(Date.now() - m.lastRunAt)} ago` : "pending";
							const state = m.lastError ? th.fg("error", "failing") : th.fg("success", "ok     ");
							return `${th.fg("accent", m.cfg.name.padEnd(16))} ${m.cfg.mode.padEnd(6)} ${state} ${String(m.alerts).padStart(3)} alerts  last run ${last}`;
						},
						header: (th) => [
							`${th.fg("accent", m.cfg.name)}  ${m.cfg.mode}${m.cfg.interval ? ` every ${m.cfg.interval}s` : ""}  ${m.alerts} alerts${m.lastError ? `  ${th.fg("error", `error: ${m.lastError.slice(0, 120)}`)}` : ""}`,
							`${th.fg("dim", "$")} ${m.cfg.command}${m.cfg.when ? th.fg("dim", `   when /${m.cfg.when}/`) : ""}`,
						],
						body: () => {
							const lines = ["── current state ──", ...m.describeState().split("\n"), "", "── alerts sent to the model (newest first) ──"];
							if (!m.history.length) lines.push("(none yet)");
							for (const h of [...m.history].reverse()) {
								lines.push(`${new Date(h.at).toLocaleTimeString()}`, ...h.text.split("\n").map((l) => `  ${l}`), "");
							}
							return lines;
						},
						stop: { label: "stop", run: () => this.stop(m.cfg.name) },
					}),
				),
		};

		pi.registerCommand("monitors", {
			description: "Monitors panel; `/monitors <name>`, `/monitors reload` (re-read monitors.json), `/monitors stop <name>`",
			getArgumentCompletions: (prefix: string) => {
				const opts = ["reload", "stop", ...this.list().map((m) => m.cfg.name)].map((v) => ({ value: v, label: v }));
				const hits = opts.filter((o) => o.value.startsWith(prefix));
				return hits.length ? hits : null;
			},
			handler: async (args: string, ctx: ExtensionContext) => {
				const [verb, name] = args.trim().split(/\s+/).filter(Boolean);
				if (verb === "reload") {
					this.stopAll();
					const problems = this.loadFromConfig(ctx);
					ctx.ui.notify(`Monitors: ${this.list().length} running${problems.length ? `\n${problems.join("\n")}` : ""}`, problems.length ? "warning" : "info");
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
			},
		});
	}
}
