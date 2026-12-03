// Terminal adapter. First hit wins: orca terminal, kitty remote control, wezterm
// mux pane, wezterm new GUI, xdg-terminal-exec, gnome-terminal. Each spec is a
// plain argv array so the fallback chain is unit-testable without opening a window.

import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { basename, delimiter, join } from "node:path";

export type TerminalMethod = "orca" | "kitty" | "wezterm-cli" | "wezterm-start" | "xdg-terminal-exec" | "gnome-terminal";

/** Which terminal owns a recorded pane/window id; control commands differ. */
export type PaneKind = "orca" | "kitty" | "wezterm";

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
	/** Working directory the terminal CLI resolves its workspace from. */
	cwd?: string;
	/** Whether stdout carries the window/pane id. */
	capture: boolean;
}

export interface Terminals {
	orca: boolean;
	kitty: boolean;
	wezterm: boolean;
	setsid: boolean;
	xdgTerminalExec: boolean;
	gnomeTerminal: boolean;
}

/** The backend a spawn method hands control of. */
export function paneKindOf(method: TerminalMethod): PaneKind | undefined {
	if (method === "orca") return "orca";
	if (method === "kitty") return "kitty";
	if (method === "wezterm-cli" || method === "wezterm-start") return "wezterm";
	return undefined;
}

export function ompArgs(request: LaunchRequest): string[] {
	const args: string[] = [];
	if (request.model) args.push("--model", request.model);
	if (request.sessionFile) args.push("--resume", request.sessionFile);
	if (request.extension) args.push("-e", request.extension);
	return args;
}

/** Spawned sessions always carry their role; the master is started by hand. */
export function launchEnv(request: LaunchRequest): string[] {
	const role = request.role ?? "lead";
	const env: string[] = [];
	// The terminal server's env, not the master's, reaches the new window; pin
	// the bus root so profile-aware runs still meet in one register.
	if (request.agentDir) env.push(`PI_CODING_AGENT_DIR=${request.agentDir}`);
	env.push(`ADA_ROLE=${role}`, `ADA_AGENT_NAME=${request.name}`, `ADA_MASTER=${request.master}`);
	return env;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Absolute path of this OMP binary. The terminal server's PATH may lack
 * ~/.local/bin, so a bare `omp` in the lead's window is not reliable. A
 * bun-run E2E reports bun as execPath and falls back to PATH.
 */
export function ompCommand(env: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath): string {
	if (basename(execPath) === "omp") return execPath;
	return findCommand("omp", env) ?? "omp";
}

/** `keepShell` appends `exec sh` for terminals whose window dies with its command. */
function shellLine(request: LaunchRequest, env: string[], args: string[], keepShell = true): string {
	const command = ["env", ...env, ompCommand(), ...args].map(shellQuote).join(" ");
	const line = `cd ${shellQuote(request.cwd)} && ${command}`;
	return keepShell ? `${line}; exec sh` : line;
}

/**
 * Ordered fallbacks: orca (the current frontend), then kitty remote control,
 * the wezterm mux, and OS defaults. A terminal that hands out a window/pane id
 * also sets ADA_PANE_KIND, so the lead records which backend may control it.
 */
export function buildLaunchSpecs(request: LaunchRequest, terminals: Terminals): LaunchSpec[] {
	const args = ompArgs(request);
	const env = launchEnv(request);
	const specs: LaunchSpec[] = [];
	if (terminals.orca) {
		specs.push({
			method: "orca",
			command: "orca",
			args: [
				"terminal",
				"create",
				"--worktree",
				"current",
				"--title",
				request.name,
				"--command",
				// Orca types --command into the tab's login shell, so the shell stays.
				shellLine(request, [...env, "ADA_PANE_KIND=orca"], args, false),
				"--json",
			],
			cwd: request.cwd,
			capture: true,
		});
	}
	if (terminals.kitty) {
		specs.push({
			method: "kitty",
			command: "kitty",
			args: [
				"@",
				"launch",
				"--type=os-window",
				"--cwd",
				request.cwd,
				"--",
				"sh",
				"-c",
				shellLine(request, [...env, "ADA_PANE_KIND=kitty"], args),
			],
			capture: true,
		});
	}
	if (terminals.wezterm) {
		specs.push({
			method: "wezterm-cli",
			command: "wezterm",
			args: [
				"cli",
				"spawn",
				"--new-window",
				"--cwd",
				request.cwd,
				"--",
				"sh",
				"-c",
				shellLine(request, [...env, "ADA_PANE_KIND=wezterm"], args),
			],
			capture: true,
		});
	}
	if (terminals.wezterm && terminals.setsid) {
		specs.push({
			method: "wezterm-start",
			command: "setsid",
			args: [
				"-f",
				"wezterm",
				"start",
				"--cwd",
				request.cwd,
				"--",
				"sh",
				"-c",
				shellLine(request, [...env, "ADA_PANE_KIND=wezterm"], args),
			],
			capture: false,
		});
	}
	// OS-default terminals hand out no id: clear inherited terminal ids so the
	// lead records no pane that this plugin could not control.
	const plainLine = shellLine(
		request,
		[
			...env,
			"KITTY_WINDOW_ID=",
			"WEZTERM_PANE=",
			"ORCA_TERMINAL_HANDLE=",
			"ORCA_PANE_KEY=",
			"ORCA_AGENT_SESSION_ID=",
			"ORCA_STRUCTURED_SESSION=",
			"TERM_PROGRAM=",
		],
		args,
	);
	if (terminals.xdgTerminalExec) {
		specs.push({
			method: "xdg-terminal-exec",
			command: "xdg-terminal-exec",
			args: ["sh", "-c", plainLine],
			capture: false,
		});
	}
	if (terminals.gnomeTerminal) {
		specs.push({
			method: "gnome-terminal",
			command: "gnome-terminal",
			args: [`--working-directory=${request.cwd}`, "--", "sh", "-c", plainLine],
			capture: false,
		});
	}
	if (specs.length === 0) {
		throw new Error(
			"no terminal available: orca needs a registered workspace; kitty needs allow_remote_control + listen_on in kitty.conf; otherwise install wezterm, xdg-terminal-exec or gnome-terminal",
		);
	}
	return specs;
}

export function findCommand(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, name);
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// not in this PATH entry
		}
	}
	return undefined;
}

export function hasCommand(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
	return findCommand(name, env) !== undefined;
}

/** Where this process runs: an Orca chat, an Orca terminal tab, or a plain terminal. */
export type Host = "orca-chat" | "orca-terminal" | "kitty" | "wezterm" | "terminal";

/**
 * Innermost terminal wins: a kitty window started from an Orca tab still carries
 * ORCA_* in its env, while an Orca tab sets TERM_PROGRAM=Orca and no kitty ids.
 */
export function detectHost(env: NodeJS.ProcessEnv = process.env): Host {
	if (env.KITTY_WINDOW_ID) return "kitty";
	if (env.WEZTERM_PANE) return "wezterm";
	if (env.ORCA_TERMINAL_HANDLE || env.TERM_PROGRAM === "Orca") return "orca-terminal";
	if (env.ORCA_STRUCTURED_SESSION || env.ORCA_AGENT_SESSION_ID) return "orca-chat";
	return "terminal";
}

/** Pane kind of this process's own terminal; undefined when it owns no id. */
export function hostPaneKind(env: NodeJS.ProcessEnv = process.env): PaneKind | undefined {
	const host = detectHost(env);
	if (host === "orca-terminal") return "orca";
	if (host === "kitty") return "kitty";
	if (host === "wezterm") return "wezterm";
	return undefined;
}

export function detectTerminals(env: NodeJS.ProcessEnv = process.env): Terminals {
	// KITTY_LISTEN_ON exists only when the running kitty allows remote control;
	// the binary alone cannot open and drive a lead window. Orca is a spawn target
	// only for a process that runs inside Orca — a foreign terminal may still have
	// the CLI on PATH.
	const host = detectHost(env);
	const inOrca = host === "orca-chat" || host === "orca-terminal";
	return {
		orca: inOrca && hasCommand("orca", env),
		kitty: Boolean(env.KITTY_LISTEN_ON) && hasCommand("kitty", env),
		wezterm: hasCommand("wezterm", env),
		setsid: hasCommand("setsid", env),
		xdgTerminalExec: hasCommand("xdg-terminal-exec", env),
		gnomeTerminal: hasCommand("gnome-terminal", env),
	};
}

/** `kitty @ launch` and `wezterm cli spawn` print the id last; warnings may precede it. */
export function lastNumericLine(stdout: string): string | undefined {
	const lines = stdout
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean)
		.reverse();
	return lines.find(line => /^\d+$/.test(line));
}

/** Parsed CLI JSON; undefined when stdout is not JSON. */
function parseJson(stdout: string): unknown {
	try {
		return JSON.parse(stdout);
	} catch {
		return undefined;
	}
}

/** One property of a parsed JSON object, narrowed to object+key before the read. */
function own(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || !(key in value)) return undefined;
	return (value as Record<string, unknown>)[key];
}

/** `orca terminal create --json` returns the runtime handle of the new tab. */
export function orcaHandle(stdout: string): string | undefined {
	const handle = own(own(own(parseJson(stdout), "result"), "terminal"), "handle");
	return typeof handle === "string" ? handle : undefined;
}

export interface OrcaSendOutcome {
	ok: boolean;
	requestId?: string;
	error?: string;
}

/** `orca agent send --json`: accepted (with a request id), refused, or a host error. */
export function orcaSendResult(stdout: string): OrcaSendOutcome {
	const root = parseJson(stdout);
	if (own(root, "ok") !== true) {
		const message = own(own(root, "error"), "message");
		return { ok: false, error: typeof message === "string" ? message : "orca agent send failed" };
	}
	const result = own(root, "result");
	if (own(result, "status") !== "accepted") {
		const message = own(result, "message");
		return { ok: false, error: typeof message === "string" ? message : "orca refused the message" };
	}
	const requestId = own(own(result, "receipt"), "requestId");
	return { ok: true, requestId: typeof requestId === "string" ? requestId : undefined };
}

/**
 * ACP chats cannot start a turn from an extension, but Orca can prompt them.
 * The chat id is the recipient's ORCA_AGENT_SESSION_ID from the bus register.
 */
export async function orcaSend(
	session: string,
	text: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<OrcaSendOutcome> {
	const cli = env.ORCA_CLI_COMMAND?.trim() || findCommand("orca", env) || "orca";
	const result = await runSpec({
		method: "orca",
		command: cli,
		args: ["agent", "send", session, text, "--json"],
		capture: true,
	});
	if (!result.ok) return { ok: false, error: result.error ?? "orca agent send failed" };
	return orcaSendResult(result.stdout);
}

/** `orca terminal read --screen --json` returns the rendered frame as a tail array. */
export function orcaTail(stdout: string): string | undefined {
	const tail = own(own(own(parseJson(stdout), "result"), "terminal"), "tail");
	return Array.isArray(tail) ? tail.join("\n") : undefined;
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
		cwd: spec.cwd,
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
		const paneId = spec.method === "orca" ? orcaHandle(result.stdout) : lastNumericLine(result.stdout);
		if (!paneId) {
			failures.push(`${spec.method}: no pane id in output`);
			continue;
		}
		return { method: spec.method, paneId };
	}
	throw new Error(`could not open a terminal: ${failures.join("; ")}`);
}

/** Control commands for a recorded id, or undefined when that terminal is gone. */
interface PaneControl {
	method: TerminalMethod;
	noun: string;
	sendText(text: string): Promise<RunResult>;
	close(): Promise<RunResult>;
	text(lines: number): Promise<RunResult>;
}

function paneControl(kind: PaneKind, paneId: string, terminals: Terminals): PaneControl | undefined {
	if (kind === "orca" && terminals.orca) {
		const run = (args: string[]) => runSpec({ method: "orca", command: "orca", args, capture: true });
		return {
			method: "orca",
			noun: "terminal",
			// Verbatim PTY input: the caller's trailing \r submits the line.
			sendText: text => run(["terminal", "send", "--terminal", paneId, "--text", text, "--json"]),
			close: () => run(["terminal", "close", "--terminal", paneId, "--json"]),
			text: async lines => {
				const result = await run([
					"terminal",
					"read",
					"--terminal",
					paneId,
					"--screen",
					"--limit",
					String(Math.max(1, lines)),
					"--json",
				]);
				return { ...result, stdout: orcaTail(result.stdout) ?? result.stdout };
			},
		};
	}
	if (kind === "kitty" && terminals.kitty) {
		const run = (args: string[]) => runSpec({ method: "kitty", command: "kitty", args, capture: true });
		return {
			method: "kitty",
			noun: "window",
			sendText: text => run(["@", "send-text", "--match", `id:${paneId}`, text]),
			close: () => run(["@", "close-window", "--match", `id:${paneId}`]),
			text: () => run(["@", "get-text", "--match", `id:${paneId}`, "--extent=all"]),
		};
	}
	if (kind === "wezterm" && terminals.wezterm) {
		const run = (args: string[]) => runSpec({ method: "wezterm-cli", command: "wezterm", args, capture: true });
		return {
			method: "wezterm-cli",
			noun: "pane",
			sendText: text => run(["cli", "send-text", "--pane-id", paneId, "--no-paste", text]),
			close: () => run(["cli", "kill-pane", "--pane-id", paneId]),
			text: lines => run(["cli", "get-text", "--pane-id", paneId, "--start-line", `-${Math.max(1, lines)}`]),
		};
	}
	return undefined;
}

/** Kill the recorded pane/window and signal the pid: omp may survive either. */
export async function closeLead(
	target: { paneId?: string; paneKind?: PaneKind; pid?: number },
	terminals: Terminals = detectTerminals(),
): Promise<string> {
	const actions: string[] = [];
	const control = target.paneId && target.paneKind ? paneControl(target.paneKind, target.paneId, terminals) : undefined;
	if (control && target.paneId) {
		const result = await control.close();
		if (result.ok) actions.push(`killed ${control.noun} ${target.paneId}`);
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

/** The window runs this: OMP, then `sh` keeps the window open for a later restart. */
export function restartCommand(request: LaunchRequest, paneKind?: PaneKind): string {
	const env = launchEnv(request);
	if (paneKind) env.push(`ADA_PANE_KIND=${paneKind}`);
	const args = ompArgs(request);
	return `${["env", ...env, ompCommand(), ...args].map(shellQuote).join(" ")}\r`;
}

export interface RestartOutcome {
	method: string;
	paneId?: string;
	how: string;
}

/**
 * Re-run OMP inside the existing window when its terminal can accept input;
 * otherwise close the old process and open a fresh terminal (OS defaults).
 */
export async function restartLead(
	target: { paneId?: string; paneKind?: PaneKind; pid?: number },
	request: LaunchRequest,
	terminals: Terminals = detectTerminals(),
): Promise<RestartOutcome> {
	const control = target.paneId && target.paneKind ? paneControl(target.paneKind, target.paneId, terminals) : undefined;
	if (control && target.paneId) {
		// The window's foreground is omp, not the shell: quit omp first, then the
		// `exec sh` tail takes over and runs the restart command.
		const stop = await control.sendText("/exit\r");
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
				const start = await control.sendText(restartCommand(request, target.paneKind));
				if (start.ok) return { method: control.method, paneId: target.paneId, how: `restarted ${control.noun} ${target.paneId}` };
			}
		}
	}
	const how = await closeLead({ paneId: target.paneId, paneKind: target.paneKind, pid: target.pid }, terminals);
	const outcome = await spawnLead(request, terminals);
	return { ...outcome, how: `${how}; ${outcome.method}` };
}

/** Visible window text for dialogs that never reach the session JSONL. */
export async function paneText(
	paneId: string,
	paneKind: PaneKind,
	lines: number,
	terminals: Terminals = detectTerminals(),
): Promise<string> {
	const control = paneControl(paneKind, paneId, terminals);
	if (!control) throw new Error(`pane text needs ${paneKind} control`);
	const result = await control.text(lines);
	if (!result.ok) throw new Error(`could not read ${control.noun} ${paneId}: ${result.error ?? "failed"}`);
	return result.stdout.trimEnd().split("\n").slice(-Math.max(1, lines)).join("\n");
}
