import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type LaunchRequest,
	type Terminals,
	buildLaunchSpecs,
	closeLead,
	detectHost,
	detectTerminals,
	hasCommand,
	hostPaneKind,
	lastNumericLine,
	launchEnv,
	ompArgs,
	ompCommand,
	orcaHandle,
	orcaSend,
	orcaSendResult,
	orcaTail,
	paneKindOf,
	restartCommand,
} from "./terminal";

const all: Terminals = { orca: true, kitty: true, wezterm: true, setsid: true, xdgTerminalExec: true, gnomeTerminal: true };

const request: LaunchRequest = {
	name: "star-lead",
	cwd: "/work/star",
	master: "master",
	role: "lead",
};

describe("launch specs", () => {
	test("orca is preferred and types env, omp args and the pane kind into a shell", () => {
		const [first, second] = buildLaunchSpecs({ ...request, model: "openai/gpt-5.2" }, all);
		expect(first?.method).toBe("orca");
		expect(first?.capture).toBe(true);
		expect(first?.cwd).toBe("/work/star");
		expect(first?.args.slice(0, 6)).toEqual(["terminal", "create", "--worktree", "current", "--title", "star-lead"]);
		expect(first?.args[6]).toBe("--command");
		expect(first?.args[8]).toBe("--json");
		const line = first?.args[7] ?? "";
		expect(line.startsWith("cd '/work/star' && ")).toBe(true);
		expect(line).toContain("'ADA_ROLE=lead'");
		expect(line).toContain("'ADA_AGENT_NAME=star-lead'");
		expect(line).toContain("'ADA_MASTER=master'");
		expect(line).toContain("'ADA_PANE_KIND=orca'");
		expect(line).toContain(`'${ompCommand()}' '--model' 'openai/gpt-5.2'`);
		// Orca types --command into its login shell, so there is no second shell.
		expect(line).not.toContain("exec sh");
		expect(second?.method).toBe("kitty");
	});

	test("kitty spawns second and carries env, omp args and the pane kind", () => {
		const spec = buildLaunchSpecs({ ...request, model: "openai/gpt-5.2" }, all)[1];
		expect(spec?.method).toBe("kitty");
		expect(spec?.capture).toBe(true);
		expect(spec?.args.slice(0, 7)).toEqual(["@", "launch", "--type=os-window", "--cwd", "/work/star", "--", "sh"]);
		const line = spec?.args[8] ?? "";
		expect(line).toContain("'ADA_ROLE=lead'");
		expect(line).toContain("'ADA_AGENT_NAME=star-lead'");
		expect(line).toContain("'ADA_PANE_KIND=kitty'");
		expect(line.endsWith("; exec sh")).toBe(true);
	});

	test("wezterm mux spawns third and tags the pane kind", () => {
		const spec = buildLaunchSpecs(request, all)[2];
		expect(spec?.method).toBe("wezterm-cli");
		expect(spec?.capture).toBe(true);
		expect(spec?.args.slice(0, 7)).toEqual(["cli", "spawn", "--new-window", "--cwd", "/work/star", "--", "sh"]);
		expect(spec?.args[8]).toContain("'ADA_PANE_KIND=wezterm'");
	});

	test("fallbacks shrink with availability", () => {
		const methods = (terminals: Terminals) => buildLaunchSpecs(request, terminals).map(spec => spec.method);
		expect(methods(all)).toEqual([
			"orca",
			"kitty",
			"wezterm-cli",
			"wezterm-start",
			"xdg-terminal-exec",
			"gnome-terminal",
		]);
		expect(methods({ ...all, orca: false })).toEqual([
			"kitty",
			"wezterm-cli",
			"wezterm-start",
			"xdg-terminal-exec",
			"gnome-terminal",
		]);
		expect(methods({ ...all, kitty: false })).toEqual([
			"orca",
			"wezterm-cli",
			"wezterm-start",
			"xdg-terminal-exec",
			"gnome-terminal",
		]);
		expect(methods({ ...all, setsid: false })).toEqual([
			"orca",
			"kitty",
			"wezterm-cli",
			"xdg-terminal-exec",
			"gnome-terminal",
		]);
		expect(methods({ ...all, wezterm: false })).toEqual(["orca", "kitty", "xdg-terminal-exec", "gnome-terminal"]);
	});

	test("no terminal at all is a clear error", () => {
		expect(() =>
			buildLaunchSpecs(request, {
				orca: false,
				kitty: false,
				wezterm: false,
				setsid: false,
				xdgTerminalExec: false,
				gnomeTerminal: false,
			}),
		).toThrow("no terminal available");
	});

	test("agentDir pins the bus root for the new window", () => {
		expect(launchEnv({ ...request, agentDir: "/home/u/.omp/agent" })[0]).toBe(
			"PI_CODING_AGENT_DIR=/home/u/.omp/agent",
		);
	});

	test("restart command re-runs omp, keeps the pane kind and submits", () => {
		const line = restartCommand({ ...request, sessionFile: "/s/session.jsonl" }, "kitty");
		expect(line).toContain(`'${ompCommand()}' '--resume' '/s/session.jsonl'`);
		expect(line).toContain("'ADA_PANE_KIND=kitty'");
		expect(line.endsWith("\r")).toBe(true);
	});

	test("resume passes --resume and -e", () => {
		expect(ompArgs({ ...request, sessionFile: "/s/session.jsonl", extension: "/p/index.ts" })).toEqual([
			"--resume",
			"/s/session.jsonl",
			"-e",
			"/p/index.ts",
		]);
	});

	test("xdg shell line quotes spaces, clears terminal ids and never relies on the caller's cwd", () => {
		const xdg = buildLaunchSpecs({ ...request, cwd: "/work/my project" }, all).find(
			spec => spec.method === "xdg-terminal-exec",
		);
		const line = xdg?.args[2] ?? "";
		expect(line.startsWith("cd '/work/my project' && ")).toBe(true);
		expect(line.endsWith("; exec sh")).toBe(true);
		expect(line).toContain("'ADA_AGENT_NAME=star-lead'");
		expect(line).toContain("'KITTY_WINDOW_ID='");
		expect(line).toContain("'WEZTERM_PANE='");
		expect(line).toContain("'ORCA_TERMINAL_HANDLE='");
		expect(line).not.toContain("ADA_PANE_KIND");
		expect(line).toContain(`'${ompCommand()}'`);
	});

	test("gnome-terminal uses --working-directory", () => {
		const gnome = buildLaunchSpecs(request, all).find(spec => spec.method === "gnome-terminal");
		expect(gnome?.args.slice(0, 4)).toEqual(["--working-directory=/work/star", "--", "sh", "-c"]);
		expect(gnome?.args[4]).toContain(`'${ompCommand()}'`);
	});

	test("pane kind maps spawn methods to control backends", () => {
		expect(paneKindOf("orca")).toBe("orca");
		expect(paneKindOf("kitty")).toBe("kitty");
		expect(paneKindOf("wezterm-cli")).toBe("wezterm");
		expect(paneKindOf("wezterm-start")).toBe("wezterm");
		expect(paneKindOf("gnome-terminal")).toBeUndefined();
	});
});

describe("helpers", () => {
	test("lastNumericLine ignores warnings", () => {
		expect(lastNumericLine("warning: no mux\n\n27\n")).toBe("27");
		expect(lastNumericLine("no id here")).toBeUndefined();
	});

	test("orca JSON carries the terminal handle and the rendered frame", () => {
		expect(orcaHandle('{"ok":true,"result":{"terminal":{"handle":"term_abc"}}}')).toBe("term_abc");
		expect(orcaHandle('{"ok":false,"error":{"code":"selector_not_found"}}')).toBeUndefined();
		expect(orcaHandle("not json")).toBeUndefined();
		expect(orcaTail('{"result":{"terminal":{"tail":["one","two"]}}}')).toBe("one\ntwo");
		expect(orcaTail('{"result":{}}')).toBeUndefined();
	});

	test("orca agent send reports the accepted request or the host's refusal", () => {
		expect(
			orcaSendResult(
				'{"ok":true,"result":{"status":"accepted","receipt":{"orcaSessionId":"s","requestId":"r1","delivery":"handed_to_agent"}}}',
			),
		).toEqual({ ok: true, requestId: "r1" });
		expect(
			orcaSendResult(
				'{"ok":false,"error":{"code":"agent_unknown","message":"No agent x on this Orca."}}',
			),
		).toEqual({ ok: false, error: "No agent x on this Orca." });
		expect(orcaSendResult('{"ok":true,"result":{"status":"refused","message":"closed"}}')).toEqual({
			ok: false,
			error: "closed",
		});
		expect(orcaSendResult("not json")).toEqual({ ok: false, error: "orca agent send failed" });
	});

	test("orcaSend hands the chat id and text to the CLI", async () => {
		const dir = await mkdtemp(join(tmpdir(), "meta-orca-"));
		const cli = join(dir, "orca");
		await writeFile(
			cli,
			`#!/bin/sh
[ "$1" = agent ] && [ "$2" = send ] && [ "$3" = session-1 ] && [ "$4" = hi ] && [ "$5" = --json ] || exit 3
printf '%s' '{"ok":true,"result":{"status":"accepted","receipt":{"requestId":"r2"}}}'
`,
		);
		await chmod(cli, 0o755);
		try {
			expect(await orcaSend("session-1", "hi", { PATH: dir, ORCA_CLI_COMMAND: cli })).toEqual({
				ok: true,
				requestId: "r2",
			});
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("orca is a spawn target only inside Orca", async () => {
		const dir = await mkdtemp(join(tmpdir(), "meta-term-"));
		try {
			await writeFile(join(dir, "orca"), "#!/bin/sh\n");
			await chmod(join(dir, "orca"), 0o755);
			expect(detectTerminals({ PATH: dir, ORCA_AGENT_SESSION_ID: "s" }).orca).toBe(true);
			expect(detectTerminals({ PATH: dir, ORCA_TERMINAL_HANDLE: "term_a" }).orca).toBe(true);
			// A foreign terminal with the CLI on PATH is not an Orca host.
			expect(detectTerminals({ PATH: dir }).orca).toBe(false);
			expect(detectTerminals({ PATH: dir, KITTY_WINDOW_ID: "1" }).orca).toBe(false);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("host detection prefers the innermost terminal", () => {
		expect(detectHost({})).toBe("terminal");
		expect(detectHost({ ORCA_STRUCTURED_SESSION: "1" })).toBe("orca-chat");
		expect(detectHost({ ORCA_AGENT_SESSION_ID: "s" })).toBe("orca-chat");
		expect(detectHost({ ORCA_TERMINAL_HANDLE: "term_a", ORCA_AGENT_SESSION_ID: "s" })).toBe("orca-terminal");
		expect(detectHost({ TERM_PROGRAM: "Orca" })).toBe("orca-terminal");
		expect(detectHost({ KITTY_WINDOW_ID: "1", ORCA_TERMINAL_HANDLE: "term_a" })).toBe("kitty");
		expect(detectHost({ WEZTERM_PANE: "3" })).toBe("wezterm");
	});

	test("host pane kinds come only from a controllable terminal", () => {
		expect(hostPaneKind({ ORCA_TERMINAL_HANDLE: "term_a" })).toBe("orca");
		expect(hostPaneKind({ KITTY_WINDOW_ID: "1" })).toBe("kitty");
		expect(hostPaneKind({ WEZTERM_PANE: "3" })).toBe("wezterm");
		expect(hostPaneKind({ ORCA_STRUCTURED_SESSION: "1" })).toBeUndefined();
		expect(hostPaneKind({})).toBeUndefined();
	});

	test("closeLead on a dead pid is idempotent", async () => {
		const none: Terminals = {
			orca: false,
			kitty: false,
			wezterm: false,
			setsid: false,
			xdgTerminalExec: false,
			gnomeTerminal: false,
		};
		expect(await closeLead({ pid: 999_999 }, none)).toBe("pid 999999 already gone");
	});

	test("kitty needs the remote-control socket, not just the binary", async () => {
		const dir = await mkdtemp(join(tmpdir(), "meta-term-"));
		try {
			await writeFile(join(dir, "kitty"), "#!/bin/sh\n");
			await chmod(join(dir, "kitty"), 0o755);
			expect(detectTerminals({ PATH: dir }).kitty).toBe(false);
			expect(detectTerminals({ PATH: dir, KITTY_LISTEN_ON: "unix:/run/kitty-1" }).kitty).toBe(true);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("ompCommand prefers this binary over the terminal PATH", () => {
		expect(ompCommand({ PATH: "/nonexistent" }, "/home/u/.local/bin/omp")).toBe("/home/u/.local/bin/omp");
		expect(ompCommand({ PATH: "/nonexistent" }, "/usr/bin/bun")).toBe("omp");
	});

	test("ompCommand falls back to a PATH lookup", async () => {
		const dir = await mkdtemp(join(tmpdir(), "meta-term-"));
		try {
			await writeFile(join(dir, "omp"), "#!/bin/sh\n");
			await chmod(join(dir, "omp"), 0o755);
			expect(ompCommand({ PATH: dir }, "/usr/bin/bun")).toBe(join(dir, "omp"));
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("hasCommand walks PATH", async () => {
		const dir = await mkdtemp(join(tmpdir(), "meta-term-"));
		try {
			await writeFile(join(dir, "probe-bin"), "#!/bin/sh\n");
			await chmod(join(dir, "probe-bin"), 0o755);
			expect(hasCommand("probe-bin", { PATH: dir })).toBe(true);
			expect(hasCommand("probe-bin", { PATH: join(dir, "missing") })).toBe(false);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
