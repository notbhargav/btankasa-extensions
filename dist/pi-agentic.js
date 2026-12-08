// src/agent.ts
import { spawn as spawn2 } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  getAgentDir,
  truncateHead,
  truncateTail
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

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

// src/agent.ts
var AGENT_BG_AFTER_SECONDS = Number(process.env.PI_AGENT_BG_AFTER_SECONDS ?? 120);
function parseAgentFile(path) {
  const raw = readFileSync(path, "utf8");
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const meta = {};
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
    tools: meta.tools ? meta.tools.split(",").map((t) => t.trim()).filter(Boolean) : void 0,
    model: meta.model || void 0,
    systemPrompt: (m ? m[2] : raw).trim(),
    source: path
  };
}
function loadAgents(ctx) {
  const dirs = [join(getAgentDir(), "agents")];
  if (ctx.isProjectTrusted()) dirs.push(join(ctx.cwd, ".pi", "agents"));
  const agents = /* @__PURE__ */ new Map();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".md")) continue;
      try {
        const def = parseAgentFile(join(dir, file));
        if (def) agents.set(def.name, def);
      } catch {
      }
    }
  }
  return agents;
}
function piInvocation(args) {
  const script = process.argv[1];
  const bunVirtual = script?.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script ?? "");
  if (script && !bunVirtual && existsSync(script)) return { command: process.execPath, args: [script, ...args] };
  const exe = basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(exe)) return { command: process.execPath, args };
  return { command: "pi", args };
}
var params = Type.Object({
  task: Type.String({
    description: "Complete, self-contained instructions. The subagent has not seen this conversation: include paths, context and what to return."
  }),
  agent: Type.Optional(Type.String({ description: "Agent definition name (see the tool description). Omit for a general-purpose agent." })),
  description: Type.Optional(Type.String({ description: "3-6 word label shown in job lists" })),
  run_in_background: Type.Optional(
    Type.Boolean({ description: "Return immediately with a job id; you are messaged with the result when it finishes." })
  )
});
function registerAgent(pi, jobs) {
  pi.registerTool({
    name: "agent",
    label: "Agent",
    description: `Run a subagent: a separate pi process with its own context window that works on a task and returns its final answer. Use it for broad searches, research and independent subtasks, so their details stay out of your context. Several agent calls in one message run in parallel. A subagent still running after ${AGENT_BG_AFTER_SECONDS}s is moved to the background; with run_in_background it starts there. Background results arrive as a message, so do not poll. Agents defined in ~/.pi/agent/agents and .pi/agents are listed by /agents.`,
    promptSnippet: "Delegate a self-contained task to a subagent with its own context window",
    promptGuidelines: [
      "Use agent for independent subtasks or wide codebase exploration; give it complete instructions because it cannot see this conversation.",
      "After starting an agent with run_in_background, continue other work; its result arrives as a message."
    ],
    parameters: params,
    async execute(_toolCallId, input, signal, onUpdate, ctx) {
      const agents = loadAgents(ctx);
      let def;
      if (input.agent) {
        def = agents.get(input.agent);
        if (!def) throw new Error(`Unknown agent "${input.agent}". Available: ${[...agents.keys()].join(", ") || "none"}`);
      }
      const args = ["--mode", "json", "-p", "--no-session"];
      const model = def?.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : void 0);
      if (model) args.push("--model", model);
      if (def?.tools?.length) args.push("--tools", def.tools.join(","));
      if (def?.systemPrompt) {
        const dir = mkdtempSync(join(tmpdir(), "pi-agentic-prompt-"));
        const file = join(dir, `${def.name}.md`);
        writeFileSync(file, def.systemPrompt, { mode: 384 });
        args.push("--append-system-prompt", file);
      }
      args.push(`Task: ${input.task}`);
      const label = `${def?.name ?? "general"}: ${input.description ?? input.task}`;
      const job = jobs.create("agent", label, ctx.cwd);
      const inv = piInvocation(args);
      const child = spawn2(inv.command, inv.args, {
        cwd: ctx.cwd,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PI_AGENTIC_SUBAGENT: "1" },
        windowsHide: true
      });
      job.pid = child.pid;
      let lastText = "";
      let turns = 0;
      let buf = "";
      const progress = () => onUpdate?.({
        content: [{ type: "text", text: `[${job.id}] turn ${turns}
${truncateTail(lastText, { maxLines: 20 }).content}` }],
        details: void 0
      });
      const handleEvent = (line) => {
        if (!line.trim()) return;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          job.log.write(`${line}
`);
          return;
        }
        if (ev.type !== "message_end" || !ev.message) return;
        const { role, content } = ev.message;
        const parts = typeof content === "string" ? [{ type: "text", text: content }] : content ?? [];
        if (role === "assistant") {
          turns++;
          const text = parts.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n").trim();
          if (text) {
            lastText = text;
            job.log.write(`
## assistant (turn ${turns})
${text}
`);
          }
          for (const p of parts) {
            if (p.type === "toolCall") job.log.write(`\u2192 ${p.name} ${JSON.stringify(p.arguments).slice(0, 300)}
`);
          }
          if (!job.background) progress();
        } else if (role === "toolResult") {
          const text = parts.map((p) => p.text ?? "").join("");
          job.log.write(`  \u2190 ${text.slice(0, 300).replace(/\n/g, "\n    ")}
`);
        }
      };
      child.stdout?.on("data", (d) => {
        buf += d.toString("utf8");
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          handleEvent(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
      });
      child.stderr?.on("data", (d) => job.log.write(d));
      const exited = new Promise((resolve) => {
        child.once("error", (err) => {
          job.log.write(`spawn error: ${String(err)}
`);
          resolve(127);
        });
        child.once("close", (code2) => {
          if (buf) handleEvent(buf);
          resolve(code2 ?? 1);
        });
      });
      void exited.then((code2) => {
        job.result = lastText;
        jobs.finish(job, code2 === 0 ? "done" : "failed", code2);
      });
      const outcome = await new Promise((resolve) => {
        if (input.run_in_background) return resolve("background");
        const timer = AGENT_BG_AFTER_SECONDS > 0 ? setTimeout(() => resolve("background"), AGENT_BG_AFTER_SECONDS * 1e3) : void 0;
        const onAbort = () => resolve("abort");
        signal?.addEventListener("abort", onAbort, { once: true });
        void exited.then(() => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve("exit");
        });
      });
      if (outcome === "abort") {
        jobs.kill(job);
        throw new Error(`Subagent ${job.id} aborted`);
      }
      if (outcome === "background") {
        jobs.moveToBackground(job);
        const why = input.run_in_background ? "Started in the background" : `Still running after ${fmtDuration(Date.now() - job.startedAt)}, moved to the background`;
        return {
          content: [
            {
              type: "text",
              text: `[${why} as job ${job.id}. Its final answer will arrive as a message, so do not poll. bg_output {"id":"${job.id}"} shows progress; bg_kill stops it.]`
            }
          ],
          details: void 0
        };
      }
      const code = await exited;
      const answer = truncateHead(lastText || "(no final answer)", { maxBytes: 50 * 1024 });
      const footer = `

[${job.id}: ${turns} turns, ${fmtDuration(Date.now() - job.startedAt)}. Transcript: ${job.logPath}]`;
      if (code !== 0) {
        const tail = truncateTail(jobs.tail(job), { maxLines: 30, maxBytes: 4e3 }).content;
        return {
          content: [{ type: "text", text: `Subagent failed (exit ${code}).
${answer.content}

${tail}${footer}` }],
          details: void 0,
          isError: true
        };
      }
      return { content: [{ type: "text", text: answer.content + footer }], details: void 0 };
    }
  });
  pi.registerCommand("agents", {
    description: "List subagent definitions",
    handler: async (_args, ctx) => {
      const agents = [...loadAgents(ctx).values()];
      ctx.ui.notify(
        agents.length ? agents.map((a) => `${a.name}${a.model ? ` (${a.model})` : ""}: ${a.description}
  ${a.source}`).join("\n") : `No agent definitions. Add Markdown files to ${join(getAgentDir(), "agents")}`,
        "info"
      );
    }
  });
}

// src/bash.ts
import { constants as osConstants } from "node:os";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type as Type2 } from "typebox";
var BG_AFTER_SECONDS = Number(process.env.PI_BG_AFTER_SECONDS ?? 30);
var params2 = Type2.Object({
  command: Type2.String({ description: "Bash command to execute" }),
  timeout: Type2.Optional(
    Type2.Number({
      description: "Timeout in seconds (optional, no default). Applies to the whole run, including time spent in the background."
    })
  ),
  run_in_background: Type2.Optional(
    Type2.Boolean({
      description: "Start the command in the background right away and return its job id. Use for servers, watchers, long builds and test suites."
    })
  )
});
function backgroundOps(job, jobs, runInBackground, shellPath) {
  return {
    exec: (command, cwd, { onData, signal, timeout, env }) => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("aborted"));
      const child = spawnShell(command, { cwd, env, shellPath });
      job.pid = child.pid;
      let forwarding = true;
      let settled = false;
      let aborted = false;
      let timedOut = false;
      const onChunk = (d) => {
        job.log.write(d);
        if (forwarding) onData(d);
      };
      child.stdout?.on("data", onChunk);
      child.stderr?.on("data", onChunk);
      const onAbort = () => {
        if (job.background) return;
        aborted = true;
        killTree(child.pid, "SIGKILL");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timeoutTimer = timeout && timeout > 0 ? setTimeout(() => {
        timedOut = true;
        killTree(child.pid, "SIGKILL");
      }, timeout * 1e3) : void 0;
      const settle = (fn) => {
        if (settled) return;
        settled = true;
        if (bgTimer) clearTimeout(bgTimer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const toBackground = () => {
        if (settled) return;
        forwarding = false;
        jobs.moveToBackground(job);
        settle(() => resolve({ exitCode: 0 }));
      };
      const bgTimer = runInBackground ? setTimeout(toBackground, 0) : BG_AFTER_SECONDS > 0 ? setTimeout(toBackground, BG_AFTER_SECONDS * 1e3) : void 0;
      child.once("error", (err) => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        jobs.finish(job, "failed", null);
        settle(() => reject(err));
      });
      child.once("exit", (code, sig) => {
        const exitCode = code ?? (sig ? 128 + (osConstants.signals[sig] ?? 0) : 1);
        setTimeout(() => {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          jobs.finish(job, timedOut ? "timeout" : exitCode === 0 ? "done" : "failed", exitCode);
          if (aborted) settle(() => reject(new Error("aborted")));
          else if (timedOut) settle(() => reject(new Error(`timeout:${timeout}`)));
          else settle(() => resolve({ exitCode }));
        }, 50);
      });
    })
  };
}
function registerBash(pi, jobs) {
  const base = createBashToolDefinition(process.cwd());
  pi.registerTool({
    name: "bash",
    label: base.label,
    description: `${base.description} Commands still running after ${BG_AFTER_SECONDS}s are moved to the background automatically and you are notified when they finish; set run_in_background to background immediately.`,
    promptSnippet: "Execute bash commands (long-running ones continue in the background)",
    promptGuidelines: [
      "When bash moves a command to the background, do not poll or sleep waiting for it: continue with other work. A message arrives automatically when the job finishes.",
      "Use bash with run_in_background for dev servers, file watchers and other commands that never exit; check them with bg_output and stop them with bg_kill."
    ],
    parameters: params2,
    // No renderCall/renderResult: pi falls back to the built-in bash renderer.
    async execute(toolCallId, input, signal, onUpdate, ctx) {
      const settings = pi.getSettings();
      const job = jobs.create("bash", input.command, ctx.cwd);
      const inner = createBashToolDefinition(ctx.cwd, {
        commandPrefix: settings.shellCommandPrefix,
        shellPath: settings.shellPath,
        operations: backgroundOps(job, jobs, input.run_in_background === true, settings.shellPath)
      });
      let result;
      try {
        result = await inner.execute(toolCallId, { command: input.command, timeout: input.timeout }, signal, onUpdate, ctx);
      } catch (err) {
        if (job.status === "running" && !job.background) jobs.finish(job, "failed", null);
        throw err;
      }
      if (!job.background) return result;
      const soFar = result.content.find((c) => c.type === "text")?.text ?? "";
      const why = input.run_in_background ? "Started in the background" : `Still running after ${fmtDuration(Date.now() - job.startedAt)}, moved to the background`;
      const text = `${soFar && soFar !== "(no output)" ? `${soFar}

` : ""}[${why} as job ${job.id} (pid ${job.pid}). Output continues in ${job.logPath}. You will get a message automatically when it finishes, so do not poll for it. Use bg_output {"id":"${job.id}"} to look at it early, or bg_kill to stop it.]`;
      return { content: [{ type: "text", text }], details: result.details };
    }
  });
}

// src/jobs.ts
import { closeSync, createWriteStream, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { tmpdir as tmpdir2 } from "node:os";
import { join as join2 } from "node:path";
import { truncateTail as truncateTail2 } from "@earendil-works/pi-coding-agent";
import { Type as Type3 } from "typebox";
var NOTIFY_TAIL_LINES = 40;
var NOTIFY_TAIL_BYTES = 4e3;
var JobManager = class {
  constructor(pi, notifier) {
    this.pi = pi;
    this.notifier = notifier;
    this.dir = join2(tmpdir2(), "pi-agentic", String(process.pid));
  }
  pi;
  notifier;
  jobs = /* @__PURE__ */ new Map();
  seq = 0;
  dir;
  create(kind, label, cwd) {
    mkdirSync(this.dir, { recursive: true });
    const id = `${kind === "bash" ? "sh" : "ag"}-${++this.seq}`;
    const logPath = join2(this.dir, `${id}.log`);
    const job = {
      id,
      kind,
      label,
      cwd,
      startedAt: Date.now(),
      status: "running",
      logPath,
      log: createWriteStream(logPath, { flags: "a" }),
      background: false
    };
    job.log.on("error", () => {
    });
    this.jobs.set(id, job);
    return job;
  }
  get(id) {
    return this.jobs.get(id);
  }
  list() {
    return [...this.jobs.values()];
  }
  running() {
    return this.list().filter((j) => j.status === "running");
  }
  moveToBackground(job) {
    job.background = true;
    this.notifier.refreshStatus();
  }
  finish(job, status, exitCode) {
    if (job.status !== "running") return;
    job.status = job.killRequested && status !== "timeout" ? "killed" : status;
    job.exitCode = exitCode;
    job.endedAt = Date.now();
    job.log.end();
    this.notifier.refreshStatus();
    if (job.background && job.status !== "killed") {
      setTimeout(() => this.notifyDone(job), 100);
    }
  }
  kill(job) {
    if (job.status !== "running") return;
    job.killRequested = true;
    terminateTree(job.pid);
  }
  killAll() {
    for (const job of this.running()) this.kill(job);
  }
  /** Last `maxBytes` of a job's log. */
  tail(job, maxBytes = 64 * 1024) {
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
  describe(job) {
    const elapsed = fmtDuration((job.endedAt ?? Date.now()) - job.startedAt);
    const code = job.exitCode !== void 0 && job.exitCode !== null ? ` exit=${job.exitCode}` : "";
    const where = job.background ? "bg" : "fg";
    return `${job.id} [${job.status}${code}, ${elapsed}, ${where}] ${oneLine(job.label, 100)}`;
  }
  notifyDone(job) {
    const elapsed = fmtDuration((job.endedAt ?? Date.now()) - job.startedAt);
    const what = job.kind === "bash" ? "Background command" : "Background agent";
    const outcome = job.status === "done" ? "finished successfully" : job.status === "timeout" ? "timed out and was killed" : `failed (exit code ${job.exitCode})`;
    let body;
    if (job.kind === "agent") {
      const result = job.result?.trim() || "(the agent produced no final answer)";
      body = `Result:
${truncateTail2(result, { maxLines: 200, maxBytes: 12e3 }).content}`;
    } else {
      const t = truncateTail2(this.tail(job).trimEnd(), { maxLines: NOTIFY_TAIL_LINES, maxBytes: NOTIFY_TAIL_BYTES });
      body = `Last output${t.truncated ? ` (last ${t.outputLines} lines)` : ""}:
${t.content || "(no output)"}`;
    }
    this.notifier.alert({
      source: "job",
      title: `${job.id} ${outcome}`,
      text: `${what} ${job.id} ${outcome} after ${elapsed}.
${job.kind === "bash" ? "Command" : "Task"}: ${oneLine(job.label, 300)}
${body}
Full log: ${job.logPath}`,
      details: { jobId: job.id, status: job.status, exitCode: job.exitCode }
    });
  }
  register() {
    const pi = this.pi;
    pi.registerTool({
      name: "bg_output",
      label: "Background output",
      description: "Show the status and recent output of a background job started by bash or agent (ids look like sh-1 or ag-2). Omit id to list all jobs.",
      promptSnippet: "Inspect background jobs (bash commands and agents) and their recent output",
      parameters: Type3.Object({
        id: Type3.Optional(Type3.String({ description: "Job id, e.g. sh-1. Omit to list all jobs." })),
        lines: Type3.Optional(Type3.Number({ description: "How many trailing output lines to show (default 50)" }))
      }),
      execute: async (_id, params3) => {
        if (!params3.id) {
          const all = this.list();
          const text2 = all.length ? all.map((j) => this.describe(j)).join("\n") : "No background jobs.";
          return { content: [{ type: "text", text: text2 }], details: void 0 };
        }
        const job = this.get(params3.id);
        if (!job) throw new Error(`No job ${params3.id}. Known: ${this.list().map((j) => j.id).join(", ") || "none"}`);
        const t = truncateTail2(this.tail(job).trimEnd(), { maxLines: params3.lines ?? 50, maxBytes: 16e3 });
        let text = `${this.describe(job)}
Log: ${job.logPath}

${t.content || "(no output yet)"}`;
        if (job.kind === "agent" && job.result) text += `

Final answer:
${job.result}`;
        return { content: [{ type: "text", text }], details: void 0 };
      }
    });
    pi.registerTool({
      name: "bg_kill",
      label: "Kill background job",
      description: "Stop a running background job (bash command or agent) by id.",
      parameters: Type3.Object({ id: Type3.String({ description: "Job id, e.g. sh-1" }) }),
      execute: async (_id, params3) => {
        const job = this.get(params3.id);
        if (!job) throw new Error(`No job ${params3.id}`);
        if (job.status !== "running") {
          return { content: [{ type: "text", text: `${job.id} already ended: ${job.status}` }], details: void 0 };
        }
        this.kill(job);
        return { content: [{ type: "text", text: `Sent SIGTERM to ${job.id}.` }], details: void 0 };
      }
    });
    pi.registerCommand("jobs", {
      description: "List background jobs, or `/jobs kill <id>`",
      handler: async (args, ctx) => {
        const [verb, id] = args.trim().split(/\s+/);
        if (verb === "kill" && id) {
          const job = this.get(id);
          if (job) this.kill(job);
          ctx.ui.notify(job ? `Killing ${id}` : `No job ${id}`, job ? "info" : "warning");
          return;
        }
        const all = this.list();
        ctx.ui.notify(all.length ? all.map((j) => this.describe(j)).join("\n") : "No background jobs.", "info");
      }
    });
  }
};
function oneLine(s, max) {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}\u2026` : flat;
}

// src/monitor.ts
import { existsSync as existsSync2, readFileSync as readFileSync2 } from "node:fs";
import { join as join3 } from "node:path";
import { createInterface } from "node:readline";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir as getAgentDir2, truncateTail as truncateTail3 } from "@earendil-works/pi-coding-agent";
import { Type as Type4 } from "typebox";
function loadConfigFile(path) {
  if (!existsSync2(path)) return [];
  const parsed = JSON.parse(readFileSync2(path, "utf8"));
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
    output = truncateTail3(output, { maxLines: 80, maxBytes: 6e3 }).content;
    const text = this.cfg.message ? this.cfg.message.replaceAll("{output}", output).replaceAll("{name}", this.cfg.name) : `[monitor ${this.cfg.name}] ${output}`;
    this.lastAlertAt = Date.now();
    this.alerts++;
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
    const dir = cfg.cwd ? join3(cwd, cfg.cwd) : cwd;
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
    const files = [join3(getAgentDir2(), "monitors.json")];
    if (ctx.isProjectTrusted()) files.push(join3(ctx.cwd, ".pi", "monitors.json"));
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
      parameters: Type4.Object({
        name: Type4.String({ description: "Unique name; starting an existing name replaces it" }),
        mode: StringEnum(["poll", "stream", "graph"]),
        command: Type4.String({ description: "Shell command" }),
        interval: Type4.Optional(Type4.Number({ description: "poll/graph: seconds between runs (default 30)" })),
        when: Type4.Optional(Type4.String({ description: "Regex filter: only alert on matching output/lines" })),
        message: Type4.Optional(Type4.String({ description: "Alert template; {output} is replaced with the output" })),
        cooldown: Type4.Optional(Type4.Number({ description: "Minimum seconds between alerts (default 10)" })),
        rules: Type4.Optional(
          Type4.Array(Type4.Record(Type4.String(), Type4.Unknown()), {
            description: 'graph: rules such as {"to":"failed"}, {"state":"pending","stuckFor":600}, {"field":"retries","gt":3}'
          })
        ),
        transform: Type4.Optional(Type4.String({ description: "graph: jq expression producing an array of nodes" })),
        fields: Type4.Optional(Type4.Array(Type4.String(), { description: "graph: node fields to include in alerts" }))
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
      parameters: Type4.Object({ name: Type4.String() }),
      execute: async (_id, input) => text(this.stop(input.name) ? `Stopped ${input.name}.` : `No monitor "${input.name}".`)
    });
    pi.registerTool({
      name: "monitor_list",
      label: "List monitors",
      description: "List running monitors with their last run, alert count and errors.",
      parameters: Type4.Object({}),
      execute: async () => text(this.list().map((m) => m.summary()).join("\n") || "No monitors running.")
    });
    pi.registerTool({
      name: "graph_status",
      label: "Graph status",
      description: "Current snapshot of a graph monitor: node counts and open issues, or one node with its state, upstream, downstream and raw data.",
      parameters: Type4.Object({
        name: Type4.String({ description: "Graph monitor name" }),
        node: Type4.Optional(Type4.String({ description: "Node id for details" }))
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
      parameters: Type4.Object({
        name: Type4.String({ description: "Graph monitor name" }),
        node: Type4.String(),
        minutes: Type4.Optional(Type4.Number({ description: "Default 30" }))
      }),
      execute: async (_id, input) => {
        const m = this.get(input.name);
        if (!(m instanceof GraphMonitor)) throw new Error(`No graph monitor "${input.name}"`);
        const minutes = input.minutes ?? 30;
        m.acks.set(input.node, Date.now() + minutes * 6e4);
        return text(`Muted ${input.node} for ${minutes} min.`);
      }
    });
    pi.registerCommand("monitors", {
      description: "List monitors; `/monitors reload` re-reads monitors.json; `/monitors stop <name>`",
      handler: async (args, ctx) => {
        const [verb, name] = args.trim().split(/\s+/);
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
        const list = this.list();
        ctx.ui.notify(list.length ? list.map((m) => m.summary()).join("\n") : "No monitors running.", "info");
      }
    });
  }
};

// src/notify.ts
var MESSAGE_TYPE = "pi-agentic";
var Notifier = class {
  constructor(pi, deliverAs = process.env.PI_AGENTIC_DELIVER || "steer") {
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
      this.ctx?.ui.notify(`pi-agentic: could not deliver alert: ${String(err)}`, "warning");
    }
  }
};

// src/index.ts
function piAgentic(pi) {
  if (process.env.PI_AGENTIC_SUBAGENT === "1") return;
  const notifier = new Notifier(pi);
  const jobs = new JobManager(pi, notifier);
  const monitors = new MonitorManager(pi, notifier);
  notifier.addStatus("pi-agentic-jobs", () => {
    const n = jobs.running().filter((j) => j.background).length;
    return n ? `\u23F3 ${n} bg job${n > 1 ? "s" : ""}` : void 0;
  });
  notifier.addStatus("pi-agentic-monitors", () => {
    const list = monitors.list();
    if (!list.length) return void 0;
    const failing = list.filter((m) => m.lastError).length;
    return `\u{1F441} ${list.length} monitor${list.length > 1 ? "s" : ""}${failing ? ` (${failing} failing)` : ""}`;
  });
  jobs.register();
  registerBash(pi, jobs);
  registerAgent(pi, jobs);
  monitors.register();
  pi.on("session_start", async (_event, ctx) => {
    notifier.bind(ctx);
    const problems = monitors.loadFromConfig(ctx);
    if (problems.length && ctx.hasUI) ctx.ui.notify(`pi-agentic monitors:
${problems.join("\n")}`, "warning");
  });
  pi.on("session_shutdown", async () => {
    monitors.stopAll();
    jobs.killAll();
    notifier.unbind();
  });
}
export {
  piAgentic as default
};
