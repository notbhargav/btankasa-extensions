import { type ChildProcess, spawn } from "node:child_process";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";

const isWindows = process.platform === "win32";

/** Spawn `command` in the user's shell (same shell resolution as pi's bash tool), in its own process group. */
export function spawnShell(
	command: string,
	opts: { cwd: string; env?: NodeJS.ProcessEnv; shellPath?: string },
): ChildProcess {
	const shell = getShellConfig(opts.shellPath);
	const transport = shell.commandTransport ?? "argv";
	const env = opts.env ?? process.env;
	const child = spawn(shell.shell, transport === "argv" ? [...shell.args, command] : shell.args, {
		cwd: opts.cwd,
		detached: !isWindows,
		env: transport === "env" ? { ...env, [SHELL_COMMAND_ENV_VAR]: command } : env,
		stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	if (transport === "stdin") {
		child.stdin?.on("error", () => {});
		child.stdin?.end(command);
	}
	return child;
}

/** Kill a process and everything in its process group. */
export function killTree(pid: number | undefined, signal: NodeJS.Signals = "SIGTERM"): void {
	if (!pid) return;
	if (isWindows) {
		spawn("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }).once("error", () => {});
		return;
	}
	try {
		process.kill(-pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			// already gone
		}
	}
}

/** SIGTERM now, SIGKILL after a grace period if it is still alive. */
export function terminateTree(pid: number | undefined, graceMs = 3000): void {
	killTree(pid, "SIGTERM");
	if (pid && !isWindows) setTimeout(() => killTree(pid, "SIGKILL"), graceMs).unref();
}

/** Run a shell command to completion and capture its output (used by monitors). */
export function runCapture(
	command: string,
	opts: { cwd: string; timeoutMs: number; shellPath?: string },
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let child: ChildProcess;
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
		child.stdout?.on("data", (d: Buffer) => {
			if (stdout.length < 4_000_000) stdout += d.toString("utf8");
		});
		child.stderr?.on("data", (d: Buffer) => {
			if (stderr.length < 100_000) stderr += d.toString("utf8");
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

export function shellQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function fmtDuration(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}
