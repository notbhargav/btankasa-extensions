/**
 * `agent` tool: run a subagent in a separate `pi` process (isolated context window), the same
 * approach as pi's examples/extensions/subagent. The difference is that subagents are jobs: they
 * can start in the background (run_in_background) or be moved there after a threshold, and the
 * model is woken with the subagent's final answer when it is done. Several can run in parallel.
 *
 * Agent definitions are Markdown files with frontmatter, same format as the pi example:
 *   ~/.pi/agent/agents/<name>.md      (global)
 *   <project>/.pi/agents/<name>.md     (project, only when the project is trusted)
 *
 *   ---
 *   name: scout
 *   description: Fast codebase recon
 *   tools: read, grep, find, ls, bash
 *   model: anthropic/claude-haiku-4-5     (optional; default: the parent's model)
 *   ---
 *   System prompt text...
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	truncateHead,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { JobManager } from "./jobs.ts";
import { fmtDuration } from "./proc.ts";

/** Seconds before a foreground subagent is moved to the background. 0 disables it. */
const AGENT_BG_AFTER_SECONDS = Number(process.env.PI_AGENT_BG_AFTER_SECONDS ?? 120);

export interface AgentDef {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	systemPrompt: string;
	source: string;
}

function parseAgentFile(path: string): AgentDef | undefined {
	const raw = readFileSync(path, "utf8");
	const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	const meta: Record<string, string> = {};
	if (m) {
		for (const line of m[1].split(/\r?\n/)) {
			const kv = line.match(/^(\w+)\s*:\s*(.*)$/);
			if (kv) meta[kv[1]] = kv[2].trim();
		}
	}
	const name = meta.name || basename(path, ".md");
	return {
		name,
		description: meta.description || "",
		tools: meta.tools
			? meta.tools
					.split(",")
					.map((t) => t.trim())
					.filter(Boolean)
			: undefined,
		model: meta.model || undefined,
		systemPrompt: (m ? m[2] : raw).trim(),
		source: path,
	};
}

export function loadAgents(ctx: ExtensionContext): Map<string, AgentDef> {
	const dirs = [join(getAgentDir(), "agents")];
	if (ctx.isProjectTrusted()) dirs.push(join(ctx.cwd, ".pi", "agents"));
	const agents = new Map<string, AgentDef>();
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		for (const file of readdirSync(dir)) {
			if (!file.endsWith(".md")) continue;
			try {
				const def = parseAgentFile(join(dir, file));
				if (def) agents.set(def.name, def); // project definitions override global ones
			} catch {
				// skip unreadable definitions
			}
		}
	}
	return agents;
}

/** How to start another pi: the same entry point this process runs, else `pi` on PATH. */
function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const bunVirtual = script?.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script ?? "");
	if (script && !bunVirtual && existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	const exe = basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(exe)) return { command: process.execPath, args }; // compiled pi binary
	return { command: "pi", args };
}

interface TextPart {
	type: string;
	text?: string;
	name?: string;
	arguments?: unknown;
}

const params = Type.Object({
	task: Type.String({
		description:
			"Complete, self-contained instructions. The subagent has not seen this conversation: include paths, context and what to return.",
	}),
	agent: Type.Optional(Type.String({ description: "Agent definition name (see the tool description). Omit for a general-purpose agent." })),
	description: Type.Optional(Type.String({ description: "3-6 word label shown in job lists" })),
	run_in_background: Type.Optional(
		Type.Boolean({ description: "Return immediately with a job id; you are messaged with the result when it finishes." }),
	),
});

export function registerAgent(pi: ExtensionAPI, jobs: JobManager): void {
	pi.registerTool({
		name: "agent",
		label: "Agent",
		description:
			"Run a subagent: a separate pi process with its own context window that works on a task and returns its final answer. " +
			"Use it for broad searches, research and independent subtasks, so their details stay out of your context. " +
			"Several agent calls in one message run in parallel. " +
			`A subagent still running after ${AGENT_BG_AFTER_SECONDS}s is moved to the background; with run_in_background it starts there. ` +
			"Background results arrive as a message, so do not poll. Agents defined in ~/.pi/agent/agents and .pi/agents are listed by /agents.",
		promptSnippet: "Delegate a self-contained task to a subagent with its own context window",
		promptGuidelines: [
			"Use agent for independent subtasks or wide codebase exploration; give it complete instructions because it cannot see this conversation.",
			"After starting an agent with run_in_background, continue other work; its result arrives as a message.",
		],
		parameters: params,
		async execute(_toolCallId, input, signal, onUpdate, ctx) {
			const agents = loadAgents(ctx);
			let def: AgentDef | undefined;
			if (input.agent) {
				def = agents.get(input.agent);
				if (!def) throw new Error(`Unknown agent "${input.agent}". Available: ${[...agents.keys()].join(", ") || "none"}`);
			}

			const args = ["--mode", "json", "-p", "--no-session"];
			const model = def?.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
			if (model) args.push("--model", model);
			if (def?.tools?.length) args.push("--tools", def.tools.join(","));
			if (def?.systemPrompt) {
				const dir = mkdtempSync(join(tmpdir(), "btankasa-extensions-prompt-"));
				const file = join(dir, `${def.name}.md`);
				writeFileSync(file, def.systemPrompt, { mode: 0o600 });
				args.push("--append-system-prompt", file);
			}
			args.push(`Task: ${input.task}`);

			const label = `${def?.name ?? "general"}: ${input.description ?? input.task}`;
			const job = jobs.create("agent", label, ctx.cwd);
			const inv = piInvocation(args);
			const child = spawn(inv.command, inv.args, {
				cwd: ctx.cwd,
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, BTANKASA_SUBAGENT: "1" },
				windowsHide: true,
			});
			job.pid = child.pid;

			let lastText = "";
			let turns = 0;
			let buf = "";
			const progress = () =>
				onUpdate?.({
					content: [{ type: "text", text: `[${job.id}] turn ${turns}\n${truncateTail(lastText, { maxLines: 20 }).content}` }],
					details: undefined,
				});

			const handleEvent = (line: string) => {
				if (!line.trim()) return;
				let ev: { type?: string; message?: { role?: string; content?: TextPart[] | string } };
				try {
					ev = JSON.parse(line);
				} catch {
					job.log.write(`${line}\n`);
					return;
				}
				if (ev.type !== "message_end" || !ev.message) return;
				const { role, content } = ev.message;
				const parts: TextPart[] = typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);
				if (role === "assistant") {
					turns++;
					const text = parts
						.filter((p) => p.type === "text")
						.map((p) => p.text ?? "")
						.join("\n")
						.trim();
					if (text) {
						lastText = text;
						job.log.write(`\n## assistant (turn ${turns})\n${text}\n`);
					}
					for (const p of parts) {
						if (p.type === "toolCall") job.log.write(`→ ${p.name} ${JSON.stringify(p.arguments).slice(0, 300)}\n`);
					}
					if (!job.background) progress();
				} else if (role === "toolResult") {
					const text = parts.map((p) => p.text ?? "").join("");
					job.log.write(`  ← ${text.slice(0, 300).replace(/\n/g, "\n    ")}\n`);
				}
			};
			child.stdout?.on("data", (d: Buffer) => {
				buf += d.toString("utf8");
				let nl: number;
				while ((nl = buf.indexOf("\n")) >= 0) {
					handleEvent(buf.slice(0, nl));
					buf = buf.slice(nl + 1);
				}
			});
			child.stderr?.on("data", (d: Buffer) => job.log.write(d));

			const exited = new Promise<number>((resolve) => {
				child.once("error", (err) => {
					job.log.write(`spawn error: ${String(err)}\n`);
					resolve(127);
				});
				child.once("close", (code) => {
					if (buf) handleEvent(buf);
					resolve(code ?? 1);
				});
			});
			void exited.then((code) => {
				job.result = lastText;
				jobs.finish(job, code === 0 ? "done" : "failed", code);
			});

			// Foreground phase: wait for exit, the background threshold, or Esc.
			const outcome = await new Promise<"exit" | "background" | "abort">((resolve) => {
				if (input.run_in_background) return resolve("background");
				const timer = AGENT_BG_AFTER_SECONDS > 0 ? setTimeout(() => resolve("background"), AGENT_BG_AFTER_SECONDS * 1000) : undefined;
				const onAbort = () => resolve("abort");
				job.detach = () => {
					job.detachedByUser = true;
					resolve("background");
				};
				jobs.refreshWorkingHint();
				signal?.addEventListener("abort", onAbort, { once: true });
				void exited.then(() => {
					if (timer) clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					resolve("exit");
				});
			});

			job.detach = undefined;
			jobs.refreshWorkingHint();
			if (outcome === "abort") {
				jobs.kill(job);
				throw new Error(`Subagent ${job.id} aborted`);
			}
			if (outcome === "background") {
				jobs.moveToBackground(job);
				const why = input.run_in_background
					? "Started in the background"
					: job.detachedByUser
						? "The user moved it to the background"
						: `Still running after ${fmtDuration(Date.now() - job.startedAt)}, moved to the background`;
				return {
					content: [
						{
							type: "text",
							text: `[${why} as job ${job.id}. Its final answer will arrive as a message, so do not poll. bg_output {"id":"${job.id}"} shows progress; bg_kill stops it.]`,
						},
					],
					details: undefined,
				};
			}

			const code = await exited;
			const answer = truncateHead(lastText || "(no final answer)", { maxBytes: 50 * 1024 });
			const footer = `\n\n[${job.id}: ${turns} turns, ${fmtDuration(Date.now() - job.startedAt)}. Transcript: ${job.logPath}]`;
			if (code !== 0) {
				const tail = truncateTail(jobs.tail(job), { maxLines: 30, maxBytes: 4000 }).content;
				return {
					content: [{ type: "text", text: `Subagent failed (exit ${code}).\n${answer.content}\n\n${tail}${footer}` }],
					details: undefined,
					isError: true,
				};
			}
			return { content: [{ type: "text", text: answer.content + footer }], details: undefined };
		},
	});

	pi.registerCommand("agents", {
		description: "List subagent definitions",
		handler: async (_args: string, ctx: ExtensionContext) => {
			const agents = [...loadAgents(ctx).values()];
			ctx.ui.notify(
				agents.length
					? agents.map((a) => `${a.name}${a.model ? ` (${a.model})` : ""}: ${a.description}\n  ${a.source}`).join("\n")
					: `No agent definitions. Add Markdown files to ${join(getAgentDir(), "agents")}`,
				"info",
			);
		},
	});
}
