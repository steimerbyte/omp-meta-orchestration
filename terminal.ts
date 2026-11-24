// Terminal adapter. First hit wins: wezterm mux pane, wezterm new GUI,
// xdg-terminal-exec, gnome-terminal. Each spec is a plain argv array so the
// fallback chain is unit-testable without opening a window.

import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

export type TerminalMethod = "wezterm-cli" | "wezterm-start" | "xdg-terminal-exec" | "gnome-terminal";

export interface LaunchRequest {
	name: string;
	cwd: string;
	master: string;
	role?: string;
	model?: string;
	sessionFile?: string;
	/** Bus root the lead must share with the master (PI_CODING_AGENT_DIR). */
	agentDir?: string;
	/** Extra `-e` for hosts that run the plugin from a checkout (E2E). */
	extension?: string;
}

export interface LaunchSpec {
	method: TerminalMethod;
	command: string;
	args: string[];
	/** Whether stdout carries the pane id (wezterm cli spawn). */
	capture: boolean;
}

export interface Terminals {
	wezterm: boolean;
	setsid: boolean;
	xdgTerminalExec: boolean;
	gnomeTerminal: boolean;
}

export function ompArgs(request: LaunchRequest): string[] {
	const args: string[] = [];
	if (request.model) args.push("--model", request.model);
	if (request.sessionFile) args.push("--resume", request.sessionFile);
	if (request.extension) args.push("-e", request.extension);
	return args;
}

/** A master has no ADA_ROLE; only spawned sessions get one. */
export function launchEnv(request: LaunchRequest): string[] {
	const role = request.role ?? "lead";
	const env: string[] = [];
	// The WezTerm server's env, not the master's, reaches the new pane; pin the
	// bus root so profile-aware runs still meet in one register.
	if (request.agentDir) env.push(`PI_CODING_AGENT_DIR=${request.agentDir}`);
	if (role === "master") {
		env.push(`ADA_AGENT_NAME=${request.name}`);
		return env;
	}
	env.push(`ADA_ROLE=${role}`, `ADA_AGENT_NAME=${request.name}`, `ADA_MASTER=${request.master}`);
	return env;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function shellLine(request: LaunchRequest, env: string[], args: string[]): string {
	const command = ["env", ...env, "omp", ...args].map(shellQuote).join(" ");
	return `cd ${shellQuote(request.cwd)} && ${command}; exec sh`;
}

/**
 * Ordered fallbacks. `wezterm cli spawn` needs the mux server; `wezterm start`
 * becomes the GUI itself, so it runs under `setsid -f` and the caller never waits.
 */
export function buildLaunchSpecs(request: LaunchRequest, terminals: Terminals): LaunchSpec[] {
	const args = ompArgs(request);
	const env = launchEnv(request);
	const specs: LaunchSpec[] = [];
	if (terminals.wezterm) {
		specs.push({
			method: "wezterm-cli",
			command: "wezterm",
			args: ["cli", "spawn", "--new-window", "--cwd", request.cwd, "--", "sh", "-c", shellLine(request, env, args)],
			capture: true,
		});
	}
	if (terminals.wezterm && terminals.setsid) {
		specs.push({
			method: "wezterm-start",
			command: "setsid",
			args: ["-f", "wezterm", "start", "--cwd", request.cwd, "--", "sh", "-c", shellLine(request, env, args)],
			capture: false,
		});
	}
	if (terminals.xdgTerminalExec) {
		specs.push({
			method: "xdg-terminal-exec",
			command: "xdg-terminal-exec",
			args: ["sh", "-c", shellLine(request, env, args)],
			capture: false,
		});
	}
	if (terminals.gnomeTerminal) {
		specs.push({
			method: "gnome-terminal",
			command: "gnome-terminal",
			args: [`--working-directory=${request.cwd}`, "--", "sh", "-c", shellLine(request, env, args)],
			capture: false,
		});
	}
	if (specs.length === 0) {
		throw new Error("no terminal available: install wezterm, xdg-terminal-exec or gnome-terminal");
	}
	return specs;
}

export function hasCommand(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		try {
			accessSync(join(dir, name), constants.X_OK);
			return true;
		} catch {
			// not in this PATH entry
		}
	}
	return false;
}

export function detectTerminals(env: NodeJS.ProcessEnv = process.env): Terminals {
	return {
		wezterm: hasCommand("wezterm", env),
		setsid: hasCommand("setsid", env),
		xdgTerminalExec: hasCommand("xdg-terminal-exec", env),
		gnomeTerminal: hasCommand("gnome-terminal", env),
	};
}

/** `wezterm cli spawn` prints the pane id last; warnings may precede it. */
export function lastNumericLine(stdout: string): string | undefined {
	const lines = stdout
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean)
		.reverse();
	return lines.find(line => /^\d+$/.test(line));
}

interface RunResult {
	ok: boolean;
	stdout: string;
	error?: string;
}

function runSpec(spec: LaunchSpec): Promise<RunResult> {
	const { promise, resolve } = Promise.withResolvers<RunResult>();
	let stdout = "";
	let stderr = "";
	let settled = false;
	const settle = (result: RunResult) => {
		if (settled) return;
		settled = true;
		resolve(result);
	};
	const child = spawn(spec.command, spec.args, {
		detached: !spec.capture,
		stdio: spec.capture ? ["ignore", "pipe", "pipe"] : ["ignore", "ignore", "ignore"],
	});
	child.stdout?.on("data", chunk => {
		stdout += String(chunk);
	});
	child.stderr?.on("data", chunk => {
		stderr += String(chunk);
	});
	child.on("error", error => settle({ ok: false, stdout, error: error.message }));
	child.on("spawn", () => {
		if (spec.capture) return;
		child.unref();
		settle({ ok: true, stdout: "" });
	});
	child.on("close", code => {
		settle(code === 0 ? { ok: true, stdout } : { ok: false, stdout, error: stderr.trim() || `exit ${code}` });
	});
	return promise;
}

export interface SpawnOutcome {
	method: TerminalMethod;
	paneId?: string;
}

/** Try each fallback in order; the first spawn that reports success wins. */
export async function spawnLead(
	request: LaunchRequest,
	terminals: Terminals = detectTerminals(),
): Promise<SpawnOutcome> {
	const failures: string[] = [];
	for (const spec of buildLaunchSpecs(request, terminals)) {
		const result = await runSpec(spec);
		if (!result.ok) {
			failures.push(`${spec.method}: ${result.error ?? "failed"}`);
			continue;
		}
		if (!spec.capture) return { method: spec.method };
		const paneId = lastNumericLine(result.stdout);
		if (!paneId) {
			failures.push(`${spec.method}: no pane id in output`);
			continue;
		}
		return { method: spec.method, paneId };
	}
	throw new Error(`could not open a terminal: ${failures.join("; ")}`);
}

/** Kill the pane and signal the pid: omp may ignore SIGHUP and survive the pane. */
export async function closeLead(
	target: { paneId?: string; pid?: number },
	terminals: Terminals = detectTerminals(),
): Promise<string> {
	const actions: string[] = [];
	if (target.paneId && terminals.wezterm) {
		const result = await runSpec({
			method: "wezterm-cli",
			command: "wezterm",
			args: ["cli", "kill-pane", "--pane-id", target.paneId],
			capture: true,
		});
		if (result.ok) actions.push(`killed pane ${target.paneId}`);
	}
	if (target.pid) {
		try {
			process.kill(target.pid, "SIGTERM");
			actions.push(`sent SIGTERM to pid ${target.pid}`);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ESRCH") throw new Error(`could not close pid ${target.pid}: ${(error as Error).message}`);
			actions.push(`pid ${target.pid} already gone`);
		}
	}
	if (actions.length === 0) throw new Error("nothing to close: no pane id and no pid on record");
	return actions.join(", ");
}

/** The pane runs this: OMP, then `sh` keeps the pane open for a later restart. */
export function restartCommand(request: LaunchRequest): string {
	const env = launchEnv(request);
	const args = ompArgs(request);
	return `${["env", ...env, "omp", ...args].map(shellQuote).join(" ")}\r`;
}

export interface RestartOutcome {
	method: string;
	paneId?: string;
	how: string;
}

/**
 * Re-run OMP inside the existing pane when WezTerm can accept input; otherwise
 * close the old process and open a fresh terminal (OS-default fallbacks).
 */
export async function restartLead(
	target: { paneId?: string; pid?: number },
	request: LaunchRequest,
	terminals: Terminals = detectTerminals(),
): Promise<RestartOutcome> {
	if (target.paneId && terminals.wezterm) {
		// The pane's foreground is omp, not the shell: quit omp first, then the
		// `exec sh` tail takes over and runs the restart command.
		const stop = await runSpec({
			method: "wezterm-cli",
			command: "wezterm",
			args: ["cli", "send-text", "--pane-id", target.paneId, "--no-paste", "/exit\r"],
			capture: true,
		});
		if (stop.ok) {
			let gone = !target.pid;
			if (target.pid) {
				const deadline = Date.now() + 10_000;
				while (Date.now() < deadline) {
					try {
						process.kill(target.pid, 0);
					} catch {
						gone = true;
						break;
					}
					await new Promise(resolve => setTimeout(resolve, 100));
				}
			}
			if (gone) {
				const start = await runSpec({
					method: "wezterm-cli",
					command: "wezterm",
					args: ["cli", "send-text", "--pane-id", target.paneId, "--no-paste", restartCommand(request)],
					capture: true,
				});
				if (start.ok) return { method: "wezterm-cli", paneId: target.paneId, how: `restarted pane ${target.paneId}` };
			}
		}
	}
	const how = await closeLead({ paneId: target.paneId, pid: target.pid }, terminals);
	const outcome = await spawnLead(request, terminals);
	return { ...outcome, how: `${how}; ${outcome.method}` };
}

export function paneTextArgs(paneId: string, lines: number): string[] {
	return ["cli", "get-text", "--pane-id", paneId, "--start-line", `-${Math.max(1, lines)}`];
}

/** Visible pane text for dialogs that never reach the session JSONL. */
export async function paneText(
	paneId: string,
	lines: number,
	terminals: Terminals = detectTerminals(),
): Promise<string> {
	if (!terminals.wezterm) throw new Error("pane text needs wezterm");
	const result = await runSpec({ method: "wezterm-cli", command: "wezterm", args: paneTextArgs(paneId, lines), capture: true });
	if (!result.ok) throw new Error(`could not read pane ${paneId}: ${result.error ?? "failed"}`);
	return result.stdout.trimEnd();
}
