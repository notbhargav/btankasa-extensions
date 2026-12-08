/**
 * Offline test harness: loads the extension with a fake ExtensionAPI, runs real shell commands,
 * and checks what would be sent to the model. No model calls.
 *
 *   PI_BG_AFTER_SECONDS=1 npm test
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_BG_AFTER_SECONDS ??= "1";
const { default: piAgentic } = await import("../src/index.ts");

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;
interface Sent {
	message: { content: string; details?: Record<string, unknown> };
	options: unknown;
}

const tools = new Map<string, any>();
const handlers = new Map<string, Handler[]>();
const sent: Sent[] = [];
const status = new Map<string, string | undefined>();

const pi: any = {
	registerTool: (t: any) => tools.set(t.name, t),
	registerCommand: () => {},
	on: (ev: string, h: Handler) => handlers.set(ev, [...(handlers.get(ev) ?? []), h]),
	sendMessage: (message: any, options: any) => sent.push({ message, options }),
	getSettings: () => ({}),
};

const work = mkdtempSync(join(tmpdir(), "pi-agentic-test-"));
const ctx: any = {
	cwd: work,
	hasUI: true,
	model: { provider: "test", id: "model" },
	thinkingLevel: undefined,
	isProjectTrusted: () => true,
	sessionManager: { getSessionId: () => "test-session", getSessionFile: () => undefined },
	ui: { notify: (m: string) => console.log(`   [notify] ${m}`), setStatus: (k: string, v?: string) => status.set(k, v) },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => T | undefined, ms: number, what: string): Promise<T> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const v = fn();
		if (v) return v;
		await sleep(50);
	}
	throw new Error(`timed out waiting for ${what}`);
}
const textOf = (r: any) => r.content.map((c: any) => c.text).join("");
const call = (name: string, params: any, signal?: AbortSignal) => tools.get(name).execute("call-1", params, signal, undefined, ctx);

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
	process.stdout.write(`• ${name}\n`);
	await fn();
	passed++;
	console.log("   ok");
}

piAgentic(pi);
for (const h of handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);

await test("bash: fast command returns normally", async () => {
	const r = await call("bash", { command: "echo hello; echo err >&2" });
	assert.match(textOf(r), /hello/);
	assert.match(textOf(r), /err/);
	assert.equal(sent.length, 0);
});

await test("bash: non-zero exit is an error result, like stock pi", async () => {
	const r = await call("bash", { command: "echo nope; exit 3" });
	assert.equal(r.isError, true);
	assert.match(textOf(r), /exited with code 3/);
});

await test("bash: long command moves to background, then wakes the model", async () => {
	const t0 = Date.now();
	const r = await call("bash", { command: "echo starting; sleep 2.5; echo finished-ok" });
	const took = Date.now() - t0;
	assert.ok(took < 2000, `tool call should return at ~1s, took ${took}ms`);
	assert.match(textOf(r), /starting/);
	assert.match(textOf(r), /moved to the background as job sh-\d+/);
	assert.equal(status.get("pi-agentic-jobs"), "⏳ 1 bg job");
	const msg = await waitFor(() => sent.find((s) => s.message.content.includes("finished-ok")), 5000, "completion message");
	assert.match(msg.message.content, /finished successfully/);
	assert.deepEqual(msg.options, { triggerTurn: true, deliverAs: "steer" });
	console.log(`   message to model:\n${msg.message.content.replace(/^/gm, "     | ")}`);
	sent.length = 0;
});

await test("bash: run_in_background returns immediately; failure is reported", async () => {
	const t0 = Date.now();
	const r = await call("bash", { command: "sleep 0.5; echo boom; exit 7", run_in_background: true });
	assert.ok(Date.now() - t0 < 500);
	assert.match(textOf(r), /Started in the background/);
	const msg = await waitFor(() => sent.find((s) => s.message.content.includes("boom")), 4000, "failure message");
	assert.match(msg.message.content, /failed \(exit code 7\)/);
	sent.length = 0;
});

await test("bash: bg_output and bg_kill; a killed job does not wake the model", async () => {
	const r = await call("bash", { command: "for i in 1 2 3 4 5 6 7 8 9; do echo tick $i; sleep 0.3; done", run_in_background: true });
	const id = textOf(r).match(/job (sh-\d+)/)![1];
	await sleep(800);
	const out = await call("bg_output", { id });
	assert.match(textOf(out), /tick 1/);
	assert.match(textOf(out), /running/);
	await call("bg_kill", { id });
	await sleep(600);
	assert.match(textOf(await call("bg_output", { id })), /killed/);
	assert.equal(sent.length, 0);
});

await test("bash: timeout still applies in the background", async () => {
	await call("bash", { command: "sleep 10", timeout: 1.5 });
	const msg = await waitFor(() => sent.find((s) => /timed out/.test(s.message.content)), 4000, "timeout message");
	assert.match(msg.message.content, /timed out and was killed/);
	sent.length = 0;
});

await test("bash: Esc (abort) before backgrounding kills the command", async () => {
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 300);
	await assert.rejects(call("bash", { command: "sleep 5" }, ac.signal), /aborted/);
});

await test("monitor poll: alerts on change, respects `when`", async () => {
	const f = join(work, "state.txt");
	writeFileSync(f, "queued");
	await call("monitor_start", { name: "ci", mode: "poll", command: `cat ${f}`, interval: 0.3, when: "completed", cooldown: 0 });
	await sleep(800);
	writeFileSync(f, "running"); // change, but does not match `when`
	await sleep(800);
	assert.equal(sent.length, 0);
	writeFileSync(f, "completed failure");
	const msg = await waitFor(() => sent.find((s) => s.message.content.includes("completed failure")), 4000, "poll alert");
	assert.match(msg.message.content, /^\[monitor ci\]/);
	await call("monitor_stop", { name: "ci" });
	sent.length = 0;
});

await test("monitor stream: matching lines become one batched alert", async () => {
	await call("monitor_start", {
		name: "log",
		mode: "stream",
		command: "echo info a; echo ERROR disk full; echo info b; echo ERROR retry failed; sleep 30",
		when: "ERROR",
	});
	const msg = await waitFor(() => sent[0], 4000, "stream alert");
	assert.match(msg.message.content, /ERROR disk full\nERROR retry failed/);
	assert.doesNotMatch(msg.message.content, /info/);
	await call("monitor_stop", { name: "log" });
	sent.length = 0;
});

await test("monitor graph: issues, root-cause grouping, stuck nodes, ack, recovery", async () => {
	const f = join(work, "graph.json");
	const graph = (states: Record<string, string>, extra: Record<string, unknown> = {}) =>
		writeFileSync(
			f,
			JSON.stringify({
				nodes: [
					{ id: "ingest", status: states.ingest, upstream: [], ...extra },
					{ id: "transform", status: states.transform, upstream: ["ingest"] },
					{ id: "publish", status: states.publish, upstream: ["transform"] },
					{ id: "report", status: states.report, upstream: [] },
				],
			}),
		);
	graph({ ingest: "running", transform: "pending", publish: "pending", report: "running" });
	await call("monitor_start", {
		name: "pipeline",
		mode: "graph",
		command: `cat ${f}`,
		transform: ".nodes | map({id, state: .status, deps: .upstream, error})",
		interval: 0.3,
		cooldown: 0,
		fields: ["error"],
		rules: [{ to: ["failed", "error"] }, { state: "pending", stuckFor: 1.5 }],
	});
	await sleep(700);
	assert.equal(sent.length, 0, "healthy start should not alert");

	// ingest and transform fail together: one alert with ingest as root, transform as fallout.
	graph({ ingest: "failed", transform: "failed", publish: "pending", report: "running" }, { error: "OOMKilled" });
	const a = await waitFor(() => sent[0], 4000, "graph alert");
	console.log(`   message to model:\n${a.message.content.replace(/^/gm, "     | ")}`);
	assert.match(a.message.content, /✗ ingest: running → failed \(error=OOMKilled\)/);
	assert.match(a.message.content, /downstream affected: transform, publish/);
	assert.doesNotMatch(a.message.content, /✗ transform/);

	// publish has been pending since start: the stuck rule fires (it may share a batch with the alert above).
	const stuck = await waitFor(() => sent.find((s) => /publish: pending/.test(s.message.content)), 4000, "stuck alert");
	assert.match(stuck.message.content, /in pending for ≥2s|for ≥1s|for ≥2s/);
	sent.length = 0;

	// Mute report, then fail it: no alert.
	await call("graph_ack", { name: "pipeline", node: "report", minutes: 5 });
	graph({ ingest: "failed", transform: "failed", publish: "pending", report: "failed" });
	await sleep(2000);
	assert.equal(sent.filter((s) => /report/.test(s.message.content)).length, 0, "muted node should not alert");

	// Recovery is reported.
	graph({ ingest: "succeeded", transform: "running", publish: "pending", report: "failed" });
	const rec = await waitFor(() => sent.find((s) => /recovered/.test(s.message.content)), 4000, "recovery alert");
	assert.match(rec.message.content, /✓ ingest: now succeeded/);

	const st = await call("graph_status", { name: "pipeline", node: "transform" });
	assert.match(textOf(st), /upstream: ingest \(succeeded\)/);
	assert.match(textOf(st), /downstream: publish/);
	await call("monitor_stop", { name: "pipeline" });
	sent.length = 0;
});

await test("monitor: config file is loaded at session_start", async () => {
	const { mkdirSync } = await import("node:fs");
	mkdirSync(join(work, ".pi"), { recursive: true });
	writeFileSync(join(work, ".pi", "monitors.json"), JSON.stringify([{ name: "fromfile", mode: "poll", command: "date +%s%N", interval: 0.3, cooldown: 0 }]));
	for (const h of handlers.get("session_shutdown") ?? []) await h({ reason: "reload" }, ctx);
	for (const h of handlers.get("session_start") ?? []) await h({ reason: "reload" }, ctx);
	await waitFor(() => sent.find((s) => /\[monitor fromfile\]/.test(s.message.content)), 4000, "config monitor alert");
	assert.equal(status.get("pi-agentic-monitors"), "👁 1 monitor");
});

for (const h of handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, ctx);
console.log(`\n${passed} tests passed`);
process.exit(0);
