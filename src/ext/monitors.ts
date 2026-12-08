/**
 * btankasa-extensions monitors: poll / stream / graph watchers that wake the model when something happens.
 * Config: ~/.pi/agent/monitors.json and (trusted projects) .pi/monitors.json. Panel: /monitors.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MonitorManager } from "../monitor.ts";
import { Notifier } from "../notify.ts";

export default function monitorsExtension(pi: ExtensionAPI) {
	if (process.env.BTANKASA_SUBAGENT === "1") return;

	const notifier = new Notifier(pi);
	const monitors = new MonitorManager(pi, notifier);

	notifier.addStatus("btankasa-extensions-monitors", () => {
		const list = monitors.list();
		if (!list.length) return undefined;
		const failing = list.filter((m) => m.lastError).length;
		return `👁 ${list.length} monitor${list.length > 1 ? "s" : ""}${failing ? ` (${failing} failing)` : ""}`;
	});

	monitors.register();

	// Resources start with the session, never in the factory (pi may load extensions without a session).
	pi.on("session_start", async (_event, ctx) => {
		notifier.bind(ctx);
		const problems = monitors.loadFromConfig(ctx);
		if (problems.length && ctx.hasUI) ctx.ui.notify(`btankasa-extensions monitors:\n${problems.join("\n")}`, "warning");
	});

	// Same idea as background_jobs: the model always knows which monitors are watching for it.
	pi.on("before_agent_start", async (event) => {
		const list = monitors.list();
		const sections = event.systemPromptOptions.sections;
		if (!list.length) {
			delete sections.monitors;
			return;
		}
		sections.monitors = [
			"Monitors are watching these for you and will message you when they fire; do not poll them yourself. monitor_list / graph_status show details, monitor_stop stops one.",
			...list.map((m) => `- ${m.cfg.name} (${m.cfg.mode}${m.cfg.interval ? `, every ${m.cfg.interval}s` : ""}): ${m.cfg.command}${m.cfg.when ? `  [alerts on /${m.cfg.when}/]` : ""}`),
		].join("\n");
	});

	pi.on("session_shutdown", async () => {
		monitors.stopAll();
		notifier.unbind();
	});
}
