/**
 * `bash` override with automatic backgrounding.
 *
 * It wraps pi's own bash tool (createBashToolDefinition) and only swaps the process backend,
 * so output streaming, truncation, temp files, PI_* env vars and the built-in renderer stay
 * exactly as in stock pi. The backend races the command against a threshold: when the
 * threshold wins, exec() resolves early with the output so far, the process keeps running,
 * and its output goes on to the job log. When it ends, JobManager wakes the model.
 */
import { constants as osConstants } from "node:os";
import { type BashOperations, createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Job, JobManager } from "./jobs.ts";
import { fmtDuration, killTree, spawnShell } from "./proc.ts";

/** Seconds before a foreground command is moved to the background. 0 disables auto-backgrounding. */
const BG_AFTER_SECONDS = Number(process.env.PI_BG_AFTER_SECONDS ?? 30);

const params = Type.Object({
	command: Type.String({ description: "Bash command to execute" }),
	timeout: Type.Optional(
		Type.Number({
			description:
				"Timeout in seconds (optional, no default). Applies to the whole run, including time spent in the background.",
		}),
	),
	run_in_background: Type.Optional(
		Type.Boolean({
			description:
				"Start the command in the background right away and return its job id. Use for servers, watchers, long builds and test suites.",
		}),
	),
});

interface Settings {
	shellPath?: string;
	shellCommandPrefix?: string;
}

function backgroundOps(job: Job, jobs: JobManager, runInBackground: boolean, shellPath?: string): BashOperations {
	return {
		exec: (command, cwd, { onData, signal, timeout, env }) =>
			new Promise((resolve, reject) => {
				if (signal?.aborted) return reject(new Error("aborted"));
				const child = spawnShell(command, { cwd, env, shellPath });
				job.pid = child.pid;

				let forwarding = true;
				let settled = false;
				let aborted = false;
				let timedOut = false;
				const onChunk = (d: Buffer) => {
					job.log.write(d);
					if (forwarding) onData(d);
				};
				child.stdout?.on("data", onChunk);
				child.stderr?.on("data", onChunk);

				const onAbort = () => {
					// Esc only cancels the foreground wait; a backgrounded job is stopped with bg_kill.
					if (job.background) return;
					aborted = true;
					killTree(child.pid, "SIGKILL");
				};
				signal?.addEventListener("abort", onAbort, { once: true });

				const timeoutTimer =
					timeout && timeout > 0
						? setTimeout(() => {
								timedOut = true;
								killTree(child.pid, "SIGKILL");
							}, timeout * 1000)
						: undefined;

				const settle = (fn: () => void) => {
					if (settled) return;
					settled = true;
					job.detach = undefined;
					if (bgTimer) clearTimeout(bgTimer);
					signal?.removeEventListener("abort", onAbort);
					fn();
				};

				const toBackground = (byUser = false) => {
					if (settled) return;
					job.detachedByUser = byUser;
					forwarding = false;
					jobs.moveToBackground(job);
					// Exit code 0 so pi's bash tool formats the output so far as a normal result.
					settle(() => resolve({ exitCode: 0 }));
				};
				job.detach = () => toBackground(true);
				jobs.refreshWorkingHint();
				const bgTimer = runInBackground
					? setTimeout(() => toBackground(), 0)
					: BG_AFTER_SECONDS > 0
						? setTimeout(() => toBackground(), BG_AFTER_SECONDS * 1000)
						: undefined;

				child.once("error", (err) => {
					if (timeoutTimer) clearTimeout(timeoutTimer);
					jobs.finish(job, "failed", null);
					settle(() => reject(err));
				});

				child.once("exit", (code, sig) => {
					const exitCode = code ?? (sig ? 128 + (osConstants.signals[sig] ?? 0) : 1);
					// Let the last buffered chunks arrive. Do not wait for "close": a grandchild
					// started with `&` can hold the pipes open forever.
					setTimeout(() => {
						if (timeoutTimer) clearTimeout(timeoutTimer);
						jobs.finish(job, timedOut ? "timeout" : exitCode === 0 ? "done" : "failed", exitCode);
						if (aborted) settle(() => reject(new Error("aborted")));
						else if (timedOut) settle(() => reject(new Error(`timeout:${timeout}`)));
						else settle(() => resolve({ exitCode }));
					}, 50);
				});
			}),
	};
}

export function registerBash(pi: ExtensionAPI, jobs: JobManager): void {
	const base = createBashToolDefinition(process.cwd());

	pi.registerTool({
		name: "bash",
		label: base.label,
		description:
			`${base.description} Commands still running after ${BG_AFTER_SECONDS}s are moved to the background automatically ` +
			"and you are notified when they finish; set run_in_background to background immediately.",
		promptSnippet: "Execute bash commands (long-running ones continue in the background)",
		promptGuidelines: [
			"When bash moves a command to the background, do not poll or sleep waiting for it: continue with other work. A message arrives automatically when the job finishes.",
			"Use bash with run_in_background for dev servers, file watchers and other commands that never exit; check them with bg_output and stop them with bg_kill.",
		],
		parameters: params,
		// No renderCall/renderResult: pi falls back to the built-in bash renderer.
		async execute(toolCallId, input, signal, onUpdate, ctx) {
			const settings = pi.getSettings() as Settings;
			const job = jobs.create("bash", input.command, ctx.cwd);
			const inner = createBashToolDefinition(ctx.cwd, {
				commandPrefix: settings.shellCommandPrefix,
				shellPath: settings.shellPath,
				operations: backgroundOps(job, jobs, input.run_in_background === true, settings.shellPath),
			});
			let result: Awaited<ReturnType<typeof inner.execute>>;
			try {
				result = await inner.execute(toolCallId, { command: input.command, timeout: input.timeout }, signal, onUpdate, ctx);
			} catch (err) {
				if (job.status === "running" && !job.background) jobs.finish(job, "failed", null);
				throw err;
			}
			if (!job.background) return result;

			const soFar = result.content.find((c) => c.type === "text")?.text ?? "";
			const why = input.run_in_background
				? "Started in the background"
				: job.detachedByUser
					? `The user moved it to the background after ${fmtDuration(Date.now() - job.startedAt)}`
					: `Still running after ${fmtDuration(Date.now() - job.startedAt)}, moved to the background`;
			const text =
				`${soFar && soFar !== "(no output)" ? `${soFar}\n\n` : ""}` +
				`[${why} as job ${job.id} (pid ${job.pid}). Output continues in ${job.logPath}. ` +
				"You will get a message automatically when it finishes, so do not poll for it. " +
				`Use bg_output {"id":"${job.id}"} to look at it early, or bg_kill to stop it.]`;
			return { content: [{ type: "text", text }], details: result.details };
		},
	});
}
