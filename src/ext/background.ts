/**
 * btankasa-extensions background: Claude Code-style background work.
 *  - bash:   commands that run too long move to the background; the model is woken when they end
 *  - agent:  subagents in separate pi processes, foreground or background
 *  - Ctrl+B: move whatever the model is waiting on to the background
 *  - bg_output, bg_kill, /jobs (live panel), /agents
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAgent } from "../agent.ts";
import { registerBash } from "../bash.ts";
import { JobManager, oneLine } from "../jobs.ts";
import { Notifier } from "../notify.ts";

/** Key that backgrounds the running bash command / subagent. Unset with PI_BG_KEY=none. */
const BG_KEY = process.env.PI_BG_KEY ?? "ctrl+b";

export default function background(pi: ExtensionAPI) {
	// Subagents started by the agent tool get stock pi: no nested backgrounding or agents.
	if (process.env.BTANKASA_SUBAGENT === "1") return;

	const notifier = new Notifier(pi);
	const jobs = new JobManager(pi, notifier);

	notifier.addStatus("btankasa-extensions-jobs", () => {
		const n = jobs.running().filter((j) => j.background).length;
		return n ? `⏳ ${n} bg job${n > 1 ? "s" : ""}` : undefined;
	});

	jobs.register();
	registerBash(pi, jobs);
	registerAgent(pi, jobs);

	jobs.backgroundKey = BG_KEY !== "none" ? BG_KEY : undefined;
	if (BG_KEY !== "none") {
		pi.registerShortcut(BG_KEY as Parameters<typeof pi.registerShortcut>[0], {
			description: "Move the running bash command or subagent to the background",
			handler: async (ctx) => {
				const moved = jobs.detachForeground();
				ctx.ui.notify(
					moved.length ? `Moved to background: ${moved.map((j) => j.id).join(", ")}` : "Nothing running in the foreground",
					"info",
				);
			},
		});
	}

	pi.on("session_start", async (_event, ctx) => notifier.bind(ctx));

	// Keep running background jobs visible to the model, even after compaction has summarized away
	// the tool calls that started them. The text only changes when a job starts or ends (no
	// timers or elapsed times), so it does not invalidate the prompt cache turn after turn.
	pi.on("before_agent_start", async (event) => {
		const bg = jobs.running().filter((j) => j.background);
		const sections = event.systemPromptOptions.sections;
		if (!bg.length) {
			delete sections.background_jobs;
			return;
		}
		sections.background_jobs = [
			"Jobs still running in the background. Each one messages you when it ends; do not poll or sleep. bg_output shows output, bg_kill stops one.",
			...bg.map((j) => `- ${j.id} (${j.kind === "agent" ? "subagent" : "bash"}): ${oneLine(j.label, 200)}  log: ${j.logPath}`),
		].join("\n");
	});

	// /new, /resume, /fork, /reload and quit end the session runtime: stop the jobs it owns.
	pi.on("session_shutdown", async () => {
		jobs.killAll();
		notifier.unbind();
	});
}
