/**
 * Background job registry shared by the bash override and the agent tool.
 *
 * A job starts in the foreground (the tool call is waiting on it). If it is moved to the
 * background, the tool call returns early and, when the job ends, the model is woken with a
 * steer message carrying the exit status and the tail of the output.
 */
import { closeSync, createWriteStream, mkdirSync, openSync, readSync, statSync, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, truncateTail } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { fmtDuration, terminateTree } from "./proc.ts";
import type { Notifier } from "./notify.ts";

export type JobKind = "bash" | "agent";
export type JobStatus = "running" | "done" | "failed" | "killed" | "timeout";

export interface Job {
	id: string;
	kind: JobKind;
	/** Command line, or "<agent>: <task>". */
	label: string;
	cwd: string;
	startedAt: number;
	endedAt?: number;
	status: JobStatus;
	exitCode?: number | null;
	pid?: number;
	logPath: string;
	log: WriteStream;
	/** True once the tool call returned and the job keeps running on its own. */
	background: boolean;
	/** Set by bg_kill so the exit is reported as killed, not failed. */
	killRequested?: boolean;
	/** Final answer of an agent job. */
	result?: string;
}

const NOTIFY_TAIL_LINES = 40;
const NOTIFY_TAIL_BYTES = 4000;

export class JobManager {
	private jobs = new Map<string, Job>();
	private seq = 0;
	private dir: string;

	constructor(
		private pi: ExtensionAPI,
		private notifier: Notifier,
	) {
		this.dir = join(tmpdir(), "pi-agentic", String(process.pid));
	}

	create(kind: JobKind, label: string, cwd: string): Job {
		mkdirSync(this.dir, { recursive: true });
		const id = `${kind === "bash" ? "sh" : "ag"}-${++this.seq}`;
		const logPath = join(this.dir, `${id}.log`);
		const job: Job = {
			id,
			kind,
			label,
			cwd,
			startedAt: Date.now(),
			status: "running",
			logPath,
			log: createWriteStream(logPath, { flags: "a" }),
			background: false,
		};
		job.log.on("error", () => {});
		this.jobs.set(id, job);
		return job;
	}

	get(id: string): Job | undefined {
		return this.jobs.get(id);
	}

	list(): Job[] {
		return [...this.jobs.values()];
	}

	running(): Job[] {
		return this.list().filter((j) => j.status === "running");
	}

	moveToBackground(job: Job): void {
		job.background = true;
		this.notifier.refreshStatus();
	}

	finish(job: Job, status: JobStatus, exitCode: number | null | undefined): void {
		if (job.status !== "running") return;
		job.status = job.killRequested && status !== "timeout" ? "killed" : status;
		job.exitCode = exitCode;
		job.endedAt = Date.now();
		job.log.end();
		this.notifier.refreshStatus();
		// Foreground jobs report through their tool result; killed jobs were stopped on purpose.
		if (job.background && job.status !== "killed") {
			// Give the log stream a moment to flush before reading its tail.
			setTimeout(() => this.notifyDone(job), 100);
		}
	}

	kill(job: Job): void {
		if (job.status !== "running") return;
		job.killRequested = true;
		terminateTree(job.pid);
	}

	killAll(): void {
		for (const job of this.running()) this.kill(job);
	}

	/** Last `maxBytes` of a job's log. */
	tail(job: Job, maxBytes = 64 * 1024): string {
		try {
			const size = statSync(job.logPath).size;
			const len = Math.min(size, maxBytes);
			const buf = Buffer.alloc(len);
			const fd = openSync(job.logPath, "r");
			try {
				readSync(fd, buf, 0, len, size - len);
			} finally {
				closeSync(fd);
			}
			return buf.toString("utf8");
		} catch {
			return "";
		}
	}

	describe(job: Job): string {
		const elapsed = fmtDuration((job.endedAt ?? Date.now()) - job.startedAt);
		const code = job.exitCode !== undefined && job.exitCode !== null ? ` exit=${job.exitCode}` : "";
		const where = job.background ? "bg" : "fg";
		return `${job.id} [${job.status}${code}, ${elapsed}, ${where}] ${oneLine(job.label, 100)}`;
	}

	private notifyDone(job: Job): void {
		const elapsed = fmtDuration((job.endedAt ?? Date.now()) - job.startedAt);
		const what = job.kind === "bash" ? "Background command" : "Background agent";
		const outcome =
			job.status === "done"
				? "finished successfully"
				: job.status === "timeout"
					? "timed out and was killed"
					: `failed (exit code ${job.exitCode})`;
		let body: string;
		if (job.kind === "agent") {
			const result = job.result?.trim() || "(the agent produced no final answer)";
			body = `Result:\n${truncateTail(result, { maxLines: 200, maxBytes: 12000 }).content}`;
		} else {
			const t = truncateTail(this.tail(job).trimEnd(), { maxLines: NOTIFY_TAIL_LINES, maxBytes: NOTIFY_TAIL_BYTES });
			body = `Last output${t.truncated ? ` (last ${t.outputLines} lines)` : ""}:\n${t.content || "(no output)"}`;
		}
		this.notifier.alert({
			source: "job",
			title: `${job.id} ${outcome}`,
			text: `${what} ${job.id} ${outcome} after ${elapsed}.\n${job.kind === "bash" ? "Command" : "Task"}: ${oneLine(job.label, 300)}\n${body}\nFull log: ${job.logPath}`,
			details: { jobId: job.id, status: job.status, exitCode: job.exitCode },
		});
	}

	register(): void {
		const pi = this.pi;

		pi.registerTool({
			name: "bg_output",
			label: "Background output",
			description:
				"Show the status and recent output of a background job started by bash or agent (ids look like sh-1 or ag-2). Omit id to list all jobs.",
			promptSnippet: "Inspect background jobs (bash commands and agents) and their recent output",
			parameters: Type.Object({
				id: Type.Optional(Type.String({ description: "Job id, e.g. sh-1. Omit to list all jobs." })),
				lines: Type.Optional(Type.Number({ description: "How many trailing output lines to show (default 50)" })),
			}),
			execute: async (_id, params) => {
				if (!params.id) {
					const all = this.list();
					const text = all.length ? all.map((j) => this.describe(j)).join("\n") : "No background jobs.";
					return { content: [{ type: "text", text }], details: undefined };
				}
				const job = this.get(params.id);
				if (!job) throw new Error(`No job ${params.id}. Known: ${this.list().map((j) => j.id).join(", ") || "none"}`);
				const t = truncateTail(this.tail(job).trimEnd(), { maxLines: params.lines ?? 50, maxBytes: 16000 });
				let text = `${this.describe(job)}\nLog: ${job.logPath}\n\n${t.content || "(no output yet)"}`;
				if (job.kind === "agent" && job.result) text += `\n\nFinal answer:\n${job.result}`;
				return { content: [{ type: "text", text }], details: undefined };
			},
		});

		pi.registerTool({
			name: "bg_kill",
			label: "Kill background job",
			description: "Stop a running background job (bash command or agent) by id.",
			parameters: Type.Object({ id: Type.String({ description: "Job id, e.g. sh-1" }) }),
			execute: async (_id, params) => {
				const job = this.get(params.id);
				if (!job) throw new Error(`No job ${params.id}`);
				if (job.status !== "running") {
					return { content: [{ type: "text", text: `${job.id} already ended: ${job.status}` }], details: undefined };
				}
				this.kill(job);
				return { content: [{ type: "text", text: `Sent SIGTERM to ${job.id}.` }], details: undefined };
			},
		});

		pi.registerCommand("jobs", {
			description: "List background jobs, or `/jobs kill <id>`",
			handler: async (args: string, ctx: ExtensionContext) => {
				const [verb, id] = args.trim().split(/\s+/);
				if (verb === "kill" && id) {
					const job = this.get(id);
					if (job) this.kill(job);
					ctx.ui.notify(job ? `Killing ${id}` : `No job ${id}`, job ? "info" : "warning");
					return;
				}
				const all = this.list();
				ctx.ui.notify(all.length ? all.map((j) => this.describe(j)).join("\n") : "No background jobs.", "info");
			},
		});
	}
}

export function oneLine(s: string, max: number): string {
	const flat = s.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
