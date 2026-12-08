/**
 * pi-agentic: Claude Code-style background work for pi.
 *
 *  - bash:      commands that run too long move to the background; you are woken when they end
 *  - agent:     subagents in separate pi processes, foreground or background
 *  - monitors:  poll / stream / graph watchers that wake the model when something happens
 *  - bg_output, bg_kill, /jobs, /agents, /monitors
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAgent } from "./agent.ts";
import { registerBash } from "./bash.ts";
import { JobManager } from "./jobs.ts";
import { MonitorManager } from "./monitor.ts";
import { Notifier } from "./notify.ts";

export default function piAgentic(pi: ExtensionAPI) {
	// Subagents started by the agent tool get stock pi: no nested backgrounding, monitors or agents.
	if (process.env.PI_AGENTIC_SUBAGENT === "1") return;

	const notifier = new Notifier(pi);
	const jobs = new JobManager(pi, notifier);
	const monitors = new MonitorManager(pi, notifier);

	notifier.addStatus("pi-agentic-jobs", () => {
		const n = jobs.running().filter((j) => j.background).length;
		return n ? `⏳ ${n} bg job${n > 1 ? "s" : ""}` : undefined;
	});
	notifier.addStatus("pi-agentic-monitors", () => {
		const list = monitors.list();
		if (!list.length) return undefined;
		const failing = list.filter((m) => m.lastError).length;
		return `👁 ${list.length} monitor${list.length > 1 ? "s" : ""}${failing ? ` (${failing} failing)` : ""}`;
	});

	jobs.register();
	registerBash(pi, jobs);
	registerAgent(pi, jobs);
	monitors.register();

	// Resources start with the session, never in the factory (pi may load extensions without a session).
	pi.on("session_start", async (_event, ctx) => {
		notifier.bind(ctx);
		const problems = monitors.loadFromConfig(ctx);
		if (problems.length && ctx.hasUI) ctx.ui.notify(`pi-agentic monitors:\n${problems.join("\n")}`, "warning");
	});

	// /new, /resume, /fork, /reload and quit all end the session runtime: stop everything it owns.
	pi.on("session_shutdown", async () => {
		monitors.stopAll();
		jobs.killAll();
		notifier.unbind();
	});
}
