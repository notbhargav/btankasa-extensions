/**
 * Background job registry shared by the bash override and the agent tool.
 *
 * A job starts in the foreground (the tool call is waiting on it). If it is moved to the
 * background, the tool call returns early and, when the job ends, the model is woken with a
 * steer message carrying the exit status and the tail of the output.
 */
import { closeSync, createWriteStream, mkdirSync, openSync, readdirSync, readSync, statSync, type WriteStream } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, type Theme, truncateTail } from "@earendil-works/pi-coding-agent";
import { openPanel, type PanelItem, type PanelSource } from "./panel.ts";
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
	log: CappedLog;
	/** True once the tool call returned and the job keeps running on its own. */
	background: boolean;
	/** Set by bg_kill so the exit is reported as killed, not failed. */
	killRequested?: boolean;
	/** Final answer of an agent job. */
	result?: string;
	/** Set while the tool call is waiting on the job: stops waiting and leaves it running (Ctrl+B). */
	detach?: () => void;
	detachedByUser?: boolean;
}

const NOTIFY_TAIL_LINES = 40;
const NOTIFY_TAIL_BYTES = 4000;
/** Per-log size cap. Output past it is dropped (the job keeps running); the start of the log is kept. */
const LOG_CAP_BYTES = Number(process.env.BTANKASA_LOG_CAP_MB ?? 50) * 1024 * 1024;

/** Append-only log file with a size cap. */
export class CappedLog {
	private stream: WriteStream;
	private written = 0;
	private capped = false;

	constructor(path: string) {
		this.stream = createWriteStream(path, { flags: "a" });
		this.stream.on("error", () => {});
	}

	write(chunk: Buffer | string): void {
		if (this.capped) return;
		const len = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
		if (this.written + len > LOG_CAP_BYTES) {
			this.capped = true;
			this.stream.write(`\n[btankasa-extensions: log reached ${LOG_CAP_BYTES / 1024 / 1024} MB; further output is not saved]\n`);
			return;
		}
		this.written += len;
		this.stream.write(chunk);
	}

	end(): void {
		this.stream.end();
	}
}

function stamp(ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export class JobManager {
	private jobs = new Map<string, Job>();
	private seq = 0;
	private fallbackDir = join(tmpdir(), "btankasa-extensions", String(process.pid));

	constructor(
		private pi: ExtensionAPI,
		private notifier: Notifier,
	) {}

	/**
	 * Logs live next to the session file (<session>.jobs/), so they survive reboots and belong to
	 * their conversation. Sessions without a file (--no-session, subagents) use $TMPDIR.
	 */
	logDir(): string {
		const file = this.notifier.context?.sessionManager.getSessionFile();
		return file ? `${file.replace(/\.jsonl$/, "")}.jobs` : this.fallbackDir;
	}

	private seededDir: string | undefined;

	/**
	 * Continue numbering after the jobs this session already ran (before /reload or /resume), so
	 * an id in an old message never refers to a different job. sh- and ag- share one counter.
	 */
	private seedFrom(dir: string): void {
		if (this.seededDir === dir) return;
		this.seededDir = dir;
		try {
			for (const f of readdirSync(dir)) {
				const m = f.match(/-(?:sh|ag)-(\d+)\.log$/);
				if (m) this.seq = Math.max(this.seq, Number(m[1]));
			}
		} catch {
			// no directory yet
		}
	}

	create(kind: JobKind, label: string, cwd: string): Job {
		const startedAt = Date.now();
		let dir = this.logDir();
		try {
			mkdirSync(dir, { recursive: true });
		} catch {
			dir = this.fallbackDir; // e.g. the session path is too long for the filesystem
			mkdirSync(dir, { recursive: true });
		}
		this.seedFrom(dir);
		const id = `${kind === "bash" ? "sh" : "ag"}-${++this.seq}`;
		const logPath = join(dir, `${stamp(startedAt)}-${id}.log`);
		const job: Job = {
			id,
			kind,
			label,
			cwd,
			startedAt,
			status: "running",
			logPath,
			log: new CappedLog(logPath),
			background: false,
		};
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

	/** Ctrl+B: move every job the model is currently waiting on to the background. */
	detachForeground(): Job[] {
		const fg = this.running().filter((j) => !j.background && j.detach);
		for (const job of fg) job.detach?.();
		return fg;
	}

	moveToBackground(job: Job): void {
		job.background = true;
		job.detach = undefined;
		this.notifier.refreshStatus();
		this.refreshWorkingHint();
	}

	/** Label of the backgrounding key for the UI hint, e.g. "ctrl+b"; undefined disables the hint. */
	backgroundKey: string | undefined;
	private hintShown = false;

	/**
	 * UI-only hint on pi's working line while the model waits on a job: "sh-3 running · ctrl+b to
	 * background". The model never sees it: it cannot press keys.
	 */
	refreshWorkingHint(): void {
		const ui = this.notifier.context?.hasUI ? this.notifier.context.ui : undefined;
		if (!ui) return;
		const fg = this.running().filter((j) => !j.background && j.detach);
		if (fg.length && this.backgroundKey) {
			const ids = fg.map((j) => j.id).join(", ");
			ui.setWorkingMessage(`${ids} running · ${this.backgroundKey} to background`);
			this.hintShown = true;
		} else if (this.hintShown) {
			ui.setWorkingMessage();
			this.hintShown = false;
		}
	}

	finish(job: Job, status: JobStatus, exitCode: number | null | undefined): void {
		if (job.status !== "running") return;
		job.status = job.killRequested && status !== "timeout" ? "killed" : status;
		job.exitCode = exitCode;
		job.endedAt = Date.now();
		job.log.end();
		job.detach = undefined;
		this.notifier.refreshStatus();
		this.refreshWorkingHint();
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

		const statusColor = (job: Job, th: Theme) => {
			const color = job.status === "running" ? "accent" : job.status === "done" ? "success" : job.status === "killed" ? "dim" : "error";
			return th.fg(color, job.status.padEnd(7));
		};
		const panelSource: PanelSource = {
			title: "Background jobs",
			empty: "No jobs yet. Long bash commands and agents show up here.",
			items: () =>
				// Running first, then newest first.
				this.list()
					.sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt)
					.map(
						(job): PanelItem => ({
							key: job.id,
							follow: true,
							line: (th) =>
								`${th.fg("accent", job.id.padEnd(5))} ${statusColor(job, th)} ${fmtDuration((job.endedAt ?? Date.now()) - job.startedAt).padStart(6)} ${th.fg("dim", job.background ? "bg" : "fg")}  ${oneLine(job.label, 200)}`,
							header: (th) => [
								`${th.fg("accent", job.id)}  ${statusColor(job, th)} ${job.exitCode !== undefined && job.exitCode !== null ? `exit ${job.exitCode}  ` : ""}${fmtDuration((job.endedAt ?? Date.now()) - job.startedAt)}  ${job.kind === "agent" ? "subagent" : "bash"}${job.pid ? `  pid ${job.pid}` : ""}`,
								`${th.fg("dim", "$")} ${oneLine(job.label, 400)}`,
								th.fg("dim", job.logPath.replace(homedir(), "~")),
							],
							body: () => {
								const text = this.tail(job, 512 * 1024);
								const lines = text.split("\n");
								if (text.length >= 512 * 1024) lines[0] = "… (earlier output in the log file)";
								if (job.kind === "agent" && job.result && job.status !== "running") lines.push("", "── final answer ──", ...job.result.split("\n"));
								return lines;
							},
							stop: job.status === "running" ? { label: "kill", run: () => this.kill(job) } : undefined,
						}),
					),
		};

		pi.registerCommand("jobs", {
			description: "Background jobs and subagents: open the live panel, `/jobs <id>` to view one, `/jobs kill <id>`",
			getArgumentCompletions: (prefix: string) => {
				const ids = this.list().map((j) => ({ value: j.id, label: `${j.id} ${j.status} ${oneLine(j.label, 50)}` }));
				const hits = ids.filter((i) => i.value.startsWith(prefix.replace(/^(view|kill)\s+/, "")));
				return hits.length ? hits : null;
			},
			handler: async (args: string, ctx: ExtensionContext) => {
				const parts = args.trim().split(/\s+/).filter(Boolean);
				if (parts[0] === "kill" && parts[1]) {
					const job = this.get(parts[1]);
					if (job) this.kill(job);
					ctx.ui.notify(job ? `Killing ${parts[1]}` : `No job ${parts[1]}`, job ? "info" : "warning");
					return;
				}
				const id = parts[0] === "view" ? parts[1] : parts[0];
				if (id && !this.get(id)) {
					ctx.ui.notify(`No job ${id}`, "warning");
					return;
				}
				await openPanel(ctx, panelSource, id);
			},
		});
	}
}

export function oneLine(s: string, max: number): string {
	const flat = s.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
