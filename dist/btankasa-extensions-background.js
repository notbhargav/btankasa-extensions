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
    child.stdin?.on("error", () => {});
    child.stdin?.end(command);
  }
  return child;
}
function killTree(pid, signal = "SIGTERM") {
  if (!pid)
    return;
  if (isWindows) {
    spawn("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }).once("error", () => {});
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}
function terminateTree(pid, graceMs = 3000) {
  killTree(pid, "SIGTERM");
  if (pid && !isWindows)
    setTimeout(() => killTree(pid, "SIGKILL"), graceMs).unref();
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
      if (stdout.length < 4000000)
        stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d) => {
      if (stderr.length < 1e5)
        stderr += d.toString("utf8");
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
  const s = Math.round(ms / 1000);
  if (s < 60)
    return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60)
    return `${m}m${String(s % 60).padStart(2, "0")}s`;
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
      if (kv)
        meta[kv[1]] = kv[2].trim();
    }
  }
  const name = meta.name || basename(path, ".md");
  return {
    name,
    description: meta.description || "",
    tools: meta.tools ? meta.tools.split(",").map((t) => t.trim()).filter(Boolean) : undefined,
    model: meta.model || undefined,
    systemPrompt: (m ? m[2] : raw).trim(),
    source: path
  };
}
function loadAgents(ctx) {
  const dirs = [join(getAgentDir(), "agents")];
  if (ctx.isProjectTrusted())
    dirs.push(join(ctx.cwd, ".pi", "agents"));
  const agents = new Map;
  for (const dir of dirs) {
    if (!existsSync(dir))
      continue;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".md"))
        continue;
      try {
        const def = parseAgentFile(join(dir, file));
        if (def)
          agents.set(def.name, def);
      } catch {}
    }
  }
  return agents;
}
function piInvocation(args) {
  const script = process.argv[1];
  const bunVirtual = script?.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script ?? "");
  if (script && !bunVirtual && existsSync(script))
    return { command: process.execPath, args: [script, ...args] };
  const exe = basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(exe))
    return { command: process.execPath, args };
  return { command: "pi", args };
}
var params = Type.Object({
  task: Type.String({
    description: "Complete, self-contained instructions. The subagent has not seen this conversation: include paths, context and what to return."
  }),
  agent: Type.Optional(Type.String({ description: "Agent definition name (see the tool description). Omit for a general-purpose agent." })),
  description: Type.Optional(Type.String({ description: "3-6 word label shown in job lists" })),
  run_in_background: Type.Optional(Type.Boolean({ description: "Return immediately with a job id; you are messaged with the result when it finishes." }))
});
function registerAgent(pi, jobs) {
  pi.registerTool({
    name: "agent",
    label: "Agent",
    description: "Run a subagent: a separate pi process with its own context window that works on a task and returns its final answer. " + "Use it for broad searches, research and independent subtasks, so their details stay out of your context. " + "Several agent calls in one message run in parallel. " + `A subagent still running after ${AGENT_BG_AFTER_SECONDS}s is moved to the background; with run_in_background it starts there. ` + "Background results arrive as a message, so do not poll. Agents defined in ~/.pi/agent/agents and .pi/agents are listed by /agents.",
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
        if (!def)
          throw new Error(`Unknown agent "${input.agent}". Available: ${[...agents.keys()].join(", ") || "none"}`);
      }
      const args = ["--mode", "json", "-p", "--no-session"];
      const model = def?.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
      if (model)
        args.push("--model", model);
      if (def?.tools?.length)
        args.push("--tools", def.tools.join(","));
      if (def?.systemPrompt) {
        const dir = mkdtempSync(join(tmpdir(), "btankasa-extensions-prompt-"));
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
        env: { ...process.env, BTANKASA_SUBAGENT: "1" },
        windowsHide: true
      });
      job.pid = child.pid;
      let lastText = "";
      let turns = 0;
      let buf = "";
      const progress = () => onUpdate?.({
        content: [{ type: "text", text: `[${job.id}] turn ${turns}
${truncateTail(lastText, { maxLines: 20 }).content}` }],
        details: undefined
      });
      const handleEvent = (line) => {
        if (!line.trim())
          return;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          job.log.write(`${line}
`);
          return;
        }
        if (ev.type !== "message_end" || !ev.message)
          return;
        const { role, content } = ev.message;
        const parts = typeof content === "string" ? [{ type: "text", text: content }] : content ?? [];
        if (role === "assistant") {
          turns++;
          const text = parts.filter((p) => p.type === "text").map((p) => p.text ?? "").join(`
`).trim();
          if (text) {
            lastText = text;
            job.log.write(`
## assistant (turn ${turns})
${text}
`);
          }
          for (const p of parts) {
            if (p.type === "toolCall")
              job.log.write(`→ ${p.name} ${JSON.stringify(p.arguments).slice(0, 300)}
`);
          }
          if (!job.background)
            progress();
        } else if (role === "toolResult") {
          const text = parts.map((p) => p.text ?? "").join("");
          job.log.write(`  ← ${text.slice(0, 300).replace(/\n/g, `
    `)}
`);
        }
      };
      child.stdout?.on("data", (d) => {
        buf += d.toString("utf8");
        let nl;
        while ((nl = buf.indexOf(`
`)) >= 0) {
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
          if (buf)
            handleEvent(buf);
          resolve(code2 ?? 1);
        });
      });
      exited.then((code2) => {
        job.result = lastText;
        jobs.finish(job, code2 === 0 ? "done" : "failed", code2);
      });
      const outcome = await new Promise((resolve) => {
        if (input.run_in_background)
          return resolve("background");
        const timer = AGENT_BG_AFTER_SECONDS > 0 ? setTimeout(() => resolve("background"), AGENT_BG_AFTER_SECONDS * 1000) : undefined;
        const onAbort = () => resolve("abort");
        job.detach = () => {
          job.detachedByUser = true;
          resolve("background");
        };
        jobs.refreshWorkingHint();
        signal?.addEventListener("abort", onAbort, { once: true });
        exited.then(() => {
          if (timer)
            clearTimeout(timer);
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
        const why = input.run_in_background ? "Started in the background" : job.detachedByUser ? "The user moved it to the background" : `Still running after ${fmtDuration(Date.now() - job.startedAt)}, moved to the background`;
        return {
          content: [
            {
              type: "text",
              text: `[${why} as job ${job.id}. Its final answer will arrive as a message, so do not poll. bg_output {"id":"${job.id}"} shows progress; bg_kill stops it.]`
            }
          ],
          details: undefined
        };
      }
      const code = await exited;
      const answer = truncateHead(lastText || "(no final answer)", { maxBytes: 50 * 1024 });
      const footer = `

[${job.id}: ${turns} turns, ${fmtDuration(Date.now() - job.startedAt)}. Transcript: ${job.logPath}]`;
      if (code !== 0) {
        const tail = truncateTail(jobs.tail(job), { maxLines: 30, maxBytes: 4000 }).content;
        return {
          content: [{ type: "text", text: `Subagent failed (exit ${code}).
${answer.content}

${tail}${footer}` }],
          details: undefined,
          isError: true
        };
      }
      return { content: [{ type: "text", text: answer.content + footer }], details: undefined };
    }
  });
  pi.registerCommand("agents", {
    description: "List subagent definitions",
    handler: async (_args, ctx) => {
      const agents = [...loadAgents(ctx).values()];
      ctx.ui.notify(agents.length ? agents.map((a) => `${a.name}${a.model ? ` (${a.model})` : ""}: ${a.description}
  ${a.source}`).join(`
`) : `No agent definitions. Add Markdown files to ${join(getAgentDir(), "agents")}`, "info");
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
  timeout: Type2.Optional(Type2.Number({
    description: "Timeout in seconds (optional, no default). Applies to the whole run, including time spent in the background."
  })),
  run_in_background: Type2.Optional(Type2.Boolean({
    description: "Start the command in the background right away and return its job id. Use for servers, watchers, long builds and test suites."
  }))
});
function backgroundOps(job, jobs, runInBackground, shellPath) {
  return {
    exec: (command, cwd, { onData, signal, timeout, env }) => new Promise((resolve, reject) => {
      if (signal?.aborted)
        return reject(new Error("aborted"));
      const child = spawnShell(command, { cwd, env, shellPath });
      job.pid = child.pid;
      let forwarding = true;
      let settled = false;
      let aborted = false;
      let timedOut = false;
      const onChunk = (d) => {
        job.log.write(d);
        if (forwarding)
          onData(d);
      };
      child.stdout?.on("data", onChunk);
      child.stderr?.on("data", onChunk);
      const onAbort = () => {
        if (job.background)
          return;
        aborted = true;
        killTree(child.pid, "SIGKILL");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timeoutTimer = timeout && timeout > 0 ? setTimeout(() => {
        timedOut = true;
        killTree(child.pid, "SIGKILL");
      }, timeout * 1000) : undefined;
      const settle = (fn) => {
        if (settled)
          return;
        settled = true;
        job.detach = undefined;
        if (bgTimer)
          clearTimeout(bgTimer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const toBackground = (byUser = false) => {
        if (settled)
          return;
        job.detachedByUser = byUser;
        forwarding = false;
        jobs.moveToBackground(job);
        settle(() => resolve({ exitCode: 0 }));
      };
      job.detach = () => toBackground(true);
      jobs.refreshWorkingHint();
      const bgTimer = runInBackground ? setTimeout(() => toBackground(), 0) : BG_AFTER_SECONDS > 0 ? setTimeout(() => toBackground(), BG_AFTER_SECONDS * 1000) : undefined;
      child.once("error", (err) => {
        if (timeoutTimer)
          clearTimeout(timeoutTimer);
        jobs.finish(job, "failed", null);
        settle(() => reject(err));
      });
      child.once("exit", (code, sig) => {
        const exitCode = code ?? (sig ? 128 + (osConstants.signals[sig] ?? 0) : 1);
        setTimeout(() => {
          if (timeoutTimer)
            clearTimeout(timeoutTimer);
          jobs.finish(job, timedOut ? "timeout" : exitCode === 0 ? "done" : "failed", exitCode);
          if (aborted)
            settle(() => reject(new Error("aborted")));
          else if (timedOut)
            settle(() => reject(new Error(`timeout:${timeout}`)));
          else
            settle(() => resolve({ exitCode }));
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
    description: `${base.description} Commands still running after ${BG_AFTER_SECONDS}s are moved to the background automatically ` + "and you are notified when they finish; set run_in_background to background immediately.",
    promptSnippet: "Execute bash commands (long-running ones continue in the background)",
    promptGuidelines: [
      "When bash moves a command to the background, do not poll or sleep waiting for it: continue with other work. A message arrives automatically when the job finishes.",
      "Use bash with run_in_background for dev servers, file watchers and other commands that never exit; check them with bg_output and stop them with bg_kill."
    ],
    parameters: params2,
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
        if (job.status === "running" && !job.background)
          jobs.finish(job, "failed", null);
        throw err;
      }
      if (!job.background)
        return result;
      const soFar = result.content.find((c) => c.type === "text")?.text ?? "";
      const why = input.run_in_background ? "Started in the background" : job.detachedByUser ? `The user moved it to the background after ${fmtDuration(Date.now() - job.startedAt)}` : `Still running after ${fmtDuration(Date.now() - job.startedAt)}, moved to the background`;
      const text = `${soFar && soFar !== "(no output)" ? `${soFar}

` : ""}` + `[${why} as job ${job.id} (pid ${job.pid}). Output continues in ${job.logPath}. ` + "You will get a message automatically when it finishes, so do not poll for it. " + `Use bg_output {"id":"${job.id}"} to look at it early, or bg_kill to stop it.]`;
      return { content: [{ type: "text", text }], details: result.details };
    }
  });
}

// src/jobs.ts
import { closeSync, createWriteStream, mkdirSync, openSync, readdirSync as readdirSync2, readSync, statSync } from "node:fs";
import { homedir, tmpdir as tmpdir2 } from "node:os";
import { join as join2 } from "node:path";
import { truncateTail as truncateTail2 } from "@earendil-works/pi-coding-agent";

// src/panel.ts
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
function cleanLine(line) {
  const cr = line.lastIndexOf("\r");
  const last = cr >= 0 ? line.slice(cr + 1) : line;
  return last.replace(/\t/g, "    ").replace(/[\x00-\x08\x0B\x0C\x0E-\x1A\x1C-\x1F\x7F]/g, "");
}

class Panel {
  tui;
  theme;
  source;
  close;
  mode;
  selected = 0;
  openKey;
  top = 0;
  following = true;
  timer;
  openedDirectly;
  constructor(tui, theme, source, close, initialKey) {
    this.tui = tui;
    this.theme = theme;
    this.source = source;
    this.close = close;
    this.openedDirectly = Boolean(initialKey);
    this.mode = initialKey ? "detail" : "list";
    if (initialKey)
      this.open(initialKey);
    this.timer = setInterval(() => this.tui.requestRender(), 500);
  }
  height() {
    return Math.max(12, Math.floor(this.tui.terminal.rows * 0.85));
  }
  open(key) {
    this.openKey = key;
    this.mode = "detail";
    const item = this.current();
    this.following = item?.follow ?? false;
    this.top = 0;
  }
  current() {
    return this.source.items().find((i) => i.key === this.openKey);
  }
  finish() {
    clearInterval(this.timer);
    this.close();
  }
  handleInput(data) {
    const items = this.source.items();
    if (this.mode === "list") {
      if (matchesKey(data, "escape") || data === "q")
        return this.finish();
      if (matchesKey(data, "up"))
        this.selected = Math.max(0, this.selected - 1);
      else if (matchesKey(data, "down"))
        this.selected = Math.min(items.length - 1, this.selected + 1);
      else if ((matchesKey(data, "enter") || matchesKey(data, "right")) && items[this.selected])
        this.open(items[this.selected].key);
      else if (data === "k")
        items[this.selected]?.stop?.run();
      this.tui.requestRender();
      return;
    }
    const page = Math.max(1, this.height() - 8);
    if (matchesKey(data, "escape") || matchesKey(data, "left") || data === "q") {
      if (this.openedDirectly)
        return this.finish();
      this.mode = "list";
    } else if (matchesKey(data, "up")) {
      this.following = false;
      this.top = Math.max(0, this.top - 1);
    } else if (matchesKey(data, "down")) {
      this.top += 1;
    } else if (matchesKey(data, "pageUp")) {
      this.following = false;
      this.top = Math.max(0, this.top - page);
    } else if (matchesKey(data, "pageDown") || data === " ") {
      this.top += page;
    } else if (data === "g" || matchesKey(data, "home")) {
      this.following = false;
      this.top = 0;
    } else if (data === "G" || matchesKey(data, "end") || data === "f") {
      this.following = data === "f" ? !this.following : true;
    } else if (data === "k") {
      this.current()?.stop?.run();
    }
    this.tui.requestRender();
  }
  render(width) {
    const th = this.theme;
    const inner = Math.max(10, width - 2);
    const pad = (s) => {
      const t = truncateToWidth(s, inner);
      return t + " ".repeat(Math.max(0, inner - visibleWidth(t)));
    };
    const row = (s) => th.fg("border", "│") + pad(s) + th.fg("border", "│");
    const rule = (title, left, right) => {
      const t = title ? ` ${title} ` : "";
      return th.fg("border", left + t + "─".repeat(Math.max(0, inner - visibleWidth(t))) + right);
    };
    const H = this.height();
    const out = [];
    if (this.mode === "list") {
      const items = this.source.items();
      this.selected = Math.min(this.selected, Math.max(0, items.length - 1));
      out.push(rule(th.fg("accent", this.source.title), "╭", "╮"));
      if (items.length === 0)
        out.push(row(` ${th.fg("dim", this.source.empty)}`));
      const room = H - 4;
      const start = Math.max(0, Math.min(this.selected - Math.floor(room / 2), items.length - room));
      items.slice(start, start + room).forEach((item2, i) => {
        const sel = start + i === this.selected;
        out.push(row(`${sel ? th.fg("accent", " ▶ ") : "   "}${item2.line(th)}`));
      });
      out.push(rule("", "├", "┤"));
      const stop2 = items[this.selected]?.stop?.label;
      out.push(row(th.fg("dim", ` ↑↓ select · Enter open${stop2 ? ` · k ${stop2}` : ""} · Esc close`)));
      out.push(rule("", "╰", "╯"));
      return out;
    }
    const item = this.current();
    if (!item) {
      this.mode = "list";
      return this.render(width);
    }
    const header = item.header(th);
    const bodyRoom = Math.max(3, H - header.length - 5);
    const lines = item.body().flatMap((l) => wrapTextWithAnsi(cleanLine(l), inner - 1));
    const maxTop = Math.max(0, lines.length - bodyRoom);
    if (this.following)
      this.top = maxTop;
    this.top = Math.min(this.top, maxTop);
    if (!this.following && this.top === maxTop && maxTop > 0) {
      this.following = true;
    }
    out.push(rule(th.fg("accent", this.source.title), "╭", "╮"));
    for (const h of header)
      out.push(row(` ${h}`));
    out.push(rule("", "├", "┤"));
    const visible = lines.slice(this.top, this.top + bodyRoom);
    for (const l of visible)
      out.push(row(` ${l}`));
    for (let i = visible.length;i < bodyRoom; i++)
      out.push(row(""));
    out.push(rule("", "├", "┤"));
    const pos = lines.length ? `${this.top + 1}-${Math.min(lines.length, this.top + bodyRoom)}/${lines.length}` : "0/0";
    const follow = this.following ? th.fg("success", "following") : th.fg("dim", "paused (f/G to follow)");
    const stop = item.stop ? ` · k ${item.stop.label}` : "";
    out.push(row(th.fg("dim", ` ${pos} · `) + follow + th.fg("dim", ` · ↑↓ PgUp PgDn g G${stop} · Esc back`)));
    out.push(rule("", "╰", "╯"));
    return out;
  }
  invalidate() {}
  dispose() {
    clearInterval(this.timer);
  }
}
async function openPanel(ctx, source, initialKey) {
  if (!ctx.hasUI || ctx.mode !== "tui") {
    const items = source.items();
    ctx.ui.notify(items.length ? items.map((i) => i.key).join(`
`) : source.empty, "info");
    return;
  }
  await ctx.ui.custom((tui, theme, _kb, done) => new Panel(tui, theme, source, () => done(undefined), initialKey), {
    overlay: true,
    overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" }
  });
}

// src/jobs.ts
import { Type as Type3 } from "typebox";
var NOTIFY_TAIL_LINES = 40;
var NOTIFY_TAIL_BYTES = 4000;
var LOG_CAP_BYTES = Number(process.env.BTANKASA_LOG_CAP_MB ?? 50) * 1024 * 1024;

class CappedLog {
  stream;
  written = 0;
  capped = false;
  constructor(path) {
    this.stream = createWriteStream(path, { flags: "a" });
    this.stream.on("error", () => {});
  }
  write(chunk) {
    if (this.capped)
      return;
    const len = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
    if (this.written + len > LOG_CAP_BYTES) {
      this.capped = true;
      this.stream.write(`
[btankasa-extensions: log reached ${LOG_CAP_BYTES / 1024 / 1024} MB; further output is not saved]
`);
      return;
    }
    this.written += len;
    this.stream.write(chunk);
  }
  end() {
    this.stream.end();
  }
}
function stamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

class JobManager {
  pi;
  notifier;
  jobs = new Map;
  seq = 0;
  fallbackDir = join2(tmpdir2(), "btankasa-extensions", String(process.pid));
  constructor(pi, notifier) {
    this.pi = pi;
    this.notifier = notifier;
  }
  logDir() {
    const file = this.notifier.context?.sessionManager.getSessionFile();
    return file ? `${file.replace(/\.jsonl$/, "")}.jobs` : this.fallbackDir;
  }
  seededDir;
  seedFrom(dir) {
    if (this.seededDir === dir)
      return;
    this.seededDir = dir;
    try {
      for (const f of readdirSync2(dir)) {
        const m = f.match(/-(?:sh|ag)-(\d+)\.log$/);
        if (m)
          this.seq = Math.max(this.seq, Number(m[1]));
      }
    } catch {}
  }
  create(kind, label, cwd) {
    const startedAt = Date.now();
    let dir = this.logDir();
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      dir = this.fallbackDir;
      mkdirSync(dir, { recursive: true });
    }
    this.seedFrom(dir);
    const id = `${kind === "bash" ? "sh" : "ag"}-${++this.seq}`;
    const logPath = join2(dir, `${stamp(startedAt)}-${id}.log`);
    const job = {
      id,
      kind,
      label,
      cwd,
      startedAt,
      status: "running",
      logPath,
      log: new CappedLog(logPath),
      background: false
    };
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
  detachForeground() {
    const fg = this.running().filter((j) => !j.background && j.detach);
    for (const job of fg)
      job.detach?.();
    return fg;
  }
  moveToBackground(job) {
    job.background = true;
    job.detach = undefined;
    this.notifier.refreshStatus();
    this.refreshWorkingHint();
  }
  backgroundKey;
  hintShown = false;
  refreshWorkingHint() {
    const ui = this.notifier.context?.hasUI ? this.notifier.context.ui : undefined;
    if (!ui)
      return;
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
  finish(job, status, exitCode) {
    if (job.status !== "running")
      return;
    job.status = job.killRequested && status !== "timeout" ? "killed" : status;
    job.exitCode = exitCode;
    job.endedAt = Date.now();
    job.log.end();
    job.detach = undefined;
    this.notifier.refreshStatus();
    this.refreshWorkingHint();
    if (job.background && job.status !== "killed") {
      setTimeout(() => this.notifyDone(job), 100);
    }
  }
  kill(job) {
    if (job.status !== "running")
      return;
    job.killRequested = true;
    terminateTree(job.pid);
  }
  killAll() {
    for (const job of this.running())
      this.kill(job);
  }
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
    const code = job.exitCode !== undefined && job.exitCode !== null ? ` exit=${job.exitCode}` : "";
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
${truncateTail2(result, { maxLines: 200, maxBytes: 12000 }).content}`;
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
          const text2 = all.length ? all.map((j) => this.describe(j)).join(`
`) : "No background jobs.";
          return { content: [{ type: "text", text: text2 }], details: undefined };
        }
        const job = this.get(params3.id);
        if (!job)
          throw new Error(`No job ${params3.id}. Known: ${this.list().map((j) => j.id).join(", ") || "none"}`);
        const t = truncateTail2(this.tail(job).trimEnd(), { maxLines: params3.lines ?? 50, maxBytes: 16000 });
        let text = `${this.describe(job)}
Log: ${job.logPath}

${t.content || "(no output yet)"}`;
        if (job.kind === "agent" && job.result)
          text += `

Final answer:
${job.result}`;
        return { content: [{ type: "text", text }], details: undefined };
      }
    });
    pi.registerTool({
      name: "bg_kill",
      label: "Kill background job",
      description: "Stop a running background job (bash command or agent) by id.",
      parameters: Type3.Object({ id: Type3.String({ description: "Job id, e.g. sh-1" }) }),
      execute: async (_id, params3) => {
        const job = this.get(params3.id);
        if (!job)
          throw new Error(`No job ${params3.id}`);
        if (job.status !== "running") {
          return { content: [{ type: "text", text: `${job.id} already ended: ${job.status}` }], details: undefined };
        }
        this.kill(job);
        return { content: [{ type: "text", text: `Sent SIGTERM to ${job.id}.` }], details: undefined };
      }
    });
    const statusColor = (job, th) => {
      const color = job.status === "running" ? "accent" : job.status === "done" ? "success" : job.status === "killed" ? "dim" : "error";
      return th.fg(color, job.status.padEnd(7));
    };
    const panelSource = {
      title: "Background jobs",
      empty: "No jobs yet. Long bash commands and agents show up here.",
      items: () => this.list().sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt).map((job) => ({
        key: job.id,
        follow: true,
        line: (th) => `${th.fg("accent", job.id.padEnd(5))} ${statusColor(job, th)} ${fmtDuration((job.endedAt ?? Date.now()) - job.startedAt).padStart(6)} ${th.fg("dim", job.background ? "bg" : "fg")}  ${oneLine(job.label, 200)}`,
        header: (th) => [
          `${th.fg("accent", job.id)}  ${statusColor(job, th)} ${job.exitCode !== undefined && job.exitCode !== null ? `exit ${job.exitCode}  ` : ""}${fmtDuration((job.endedAt ?? Date.now()) - job.startedAt)}  ${job.kind === "agent" ? "subagent" : "bash"}${job.pid ? `  pid ${job.pid}` : ""}`,
          `${th.fg("dim", "$")} ${oneLine(job.label, 400)}`,
          th.fg("dim", job.logPath.replace(homedir(), "~"))
        ],
        body: () => {
          const text = this.tail(job, 512 * 1024);
          const lines = text.split(`
`);
          if (text.length >= 512 * 1024)
            lines[0] = "… (earlier output in the log file)";
          if (job.kind === "agent" && job.result && job.status !== "running")
            lines.push("", "── final answer ──", ...job.result.split(`
`));
          return lines;
        },
        stop: job.status === "running" ? { label: "kill", run: () => this.kill(job) } : undefined
      }))
    };
    pi.registerCommand("jobs", {
      description: "Background jobs and subagents: open the live panel, `/jobs <id>` to view one, `/jobs kill <id>`",
      getArgumentCompletions: (prefix) => {
        const ids = this.list().map((j) => ({ value: j.id, label: `${j.id} ${j.status} ${oneLine(j.label, 50)}` }));
        const hits = ids.filter((i) => i.value.startsWith(prefix.replace(/^(view|kill)\s+/, "")));
        return hits.length ? hits : null;
      },
      handler: async (args, ctx) => {
        const parts = args.trim().split(/\s+/).filter(Boolean);
        if (parts[0] === "kill" && parts[1]) {
          const job = this.get(parts[1]);
          if (job)
            this.kill(job);
          ctx.ui.notify(job ? `Killing ${parts[1]}` : `No job ${parts[1]}`, job ? "info" : "warning");
          return;
        }
        const id = parts[0] === "view" ? parts[1] : parts[0];
        if (id && !this.get(id)) {
          ctx.ui.notify(`No job ${id}`, "warning");
          return;
        }
        await openPanel(ctx, panelSource, id);
      }
    });
  }
}
function oneLine(s, max) {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// src/notify.ts
var MESSAGE_TYPE = "btankasa-extensions";

class Notifier {
  pi;
  deliverAs;
  ctx;
  active = false;
  statusParts = new Map;
  constructor(pi, deliverAs = process.env.BTANKASA_DELIVER || "steer") {
    this.pi = pi;
    this.deliverAs = deliverAs;
  }
  bind(ctx) {
    this.ctx = ctx;
    this.active = true;
    this.refreshStatus();
  }
  unbind() {
    this.active = false;
    if (this.ctx?.hasUI) {
      for (const key of this.statusParts.keys())
        this.ctx.ui.setStatus(key, undefined);
    }
    this.ctx = undefined;
  }
  get context() {
    return this.ctx;
  }
  addStatus(key, fn) {
    this.statusParts.set(key, fn);
  }
  refreshStatus() {
    if (!this.active || !this.ctx?.hasUI)
      return;
    for (const [key, fn] of this.statusParts)
      this.ctx.ui.setStatus(key, fn());
  }
  alert(alert) {
    if (!this.active)
      return;
    try {
      this.pi.sendMessage({
        customType: MESSAGE_TYPE,
        content: alert.text,
        display: true,
        details: { source: alert.source, title: alert.title, ...alert.details }
      }, { triggerTurn: true, deliverAs: this.deliverAs });
    } catch (err) {
      this.ctx?.ui.notify(`btankasa-extensions: could not deliver alert: ${String(err)}`, "warning");
    }
  }
}

// src/ext/background.ts
var BG_KEY = process.env.PI_BG_KEY ?? "ctrl+b";
function background(pi) {
  if (process.env.BTANKASA_SUBAGENT === "1")
    return;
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
    pi.registerShortcut(BG_KEY, {
      description: "Move the running bash command or subagent to the background",
      handler: async (ctx) => {
        const moved = jobs.detachForeground();
        ctx.ui.notify(moved.length ? `Moved to background: ${moved.map((j) => j.id).join(", ")}` : "Nothing running in the foreground", "info");
      }
    });
  }
  pi.on("session_start", async (_event, ctx) => notifier.bind(ctx));
  pi.on("before_agent_start", async (event) => {
    const bg = jobs.running().filter((j) => j.background);
    const sections = event.systemPromptOptions.sections;
    if (!bg.length) {
      delete sections.background_jobs;
      return;
    }
    sections.background_jobs = [
      "Jobs still running in the background. Each one messages you when it ends; do not poll or sleep. bg_output shows output, bg_kill stops one.",
      ...bg.map((j) => `- ${j.id} (${j.kind === "agent" ? "subagent" : "bash"}): ${oneLine(j.label, 200)}  log: ${j.logPath}`)
    ].join(`
`);
  });
  pi.on("session_shutdown", async () => {
    jobs.killAll();
    notifier.unbind();
  });
}
export {
  background as default
};
