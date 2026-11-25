import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type LaunchRequest,
	type Terminals,
	buildLaunchSpecs,
	closeLead,
	detectTerminals,
	hasCommand,
	lastNumericLine,
	launchEnv,
	ompArgs,
	ompCommand,
	paneKindOf,
	restartCommand,
} from "./terminal";

const all: Terminals = { kitty: true, wezterm: true, setsid: true, xdgTerminalExec: true, gnomeTerminal: true };

const request: LaunchRequest = {
	name: "star-lead",
	cwd: "/work/star",
	master: "master",
	role: "lead",
};

describe("launch specs", () => {
	test("kitty is preferred and carries env, omp args and the pane kind", () => {
		const [first, second] = buildLaunchSpecs({ ...request, model: "openai/gpt-5.2" }, all);
		expect(first?.method).toBe("kitty");
		expect(first?.capture).toBe(true);
		expect(first?.args.slice(0, 7)).toEqual(["@", "launch", "--type=os-window", "--cwd", "/work/star", "--", "sh"]);
		const line = first?.args[8] ?? "";
		expect(line).toContain("'ADA_ROLE=lead'");
		expect(line).toContain("'ADA_AGENT_NAME=star-lead'");
		expect(line).toContain("'ADA_MASTER=master'");
		expect(line).toContain("'ADA_PANE_KIND=kitty'");
		expect(line).toContain(`'${ompCommand()}' '--model' 'openai/gpt-5.2'`);
		expect(line.endsWith("; exec sh")).toBe(true);
		expect(second?.method).toBe("wezterm-cli");
	});

	test("wezterm mux spawns second and tags the pane kind", () => {
		const spec = buildLaunchSpecs(request, all)[1];
		expect(spec?.method).toBe("wezterm-cli");
		expect(spec?.capture).toBe(true);
		expect(spec?.args.slice(0, 7)).toEqual(["cli", "spawn", "--new-window", "--cwd", "/work/star", "--", "sh"]);
		expect(spec?.args[8]).toContain("'ADA_PANE_KIND=wezterm'");
	});

	test("fallbacks shrink with availability", () => {
		expect(buildLaunchSpecs(request, { ...all, kitty: false }).map(spec => spec.method)).toEqual([
			"wezterm-cli",
			"wezterm-start",
			"xdg-terminal-exec",
			"gnome-terminal",
		]);
		expect(buildLaunchSpecs(request, { ...all, setsid: false }).map(spec => spec.method)).toEqual([
			"kitty",
			"wezterm-cli",
			"xdg-terminal-exec",
			"gnome-terminal",
		]);
		expect(
			buildLaunchSpecs(request, { ...all, wezterm: false }).map(spec => spec.method),
		).toEqual(["kitty", "xdg-terminal-exec", "gnome-terminal"]);
	});

	test("no terminal at all is a clear error", () => {
		expect(() =>
			buildLaunchSpecs(request, { kitty: false, wezterm: false, setsid: false, xdgTerminalExec: false, gnomeTerminal: false }),
		).toThrow("no terminal available");
	});

	test("master role gets no ADA_ROLE and no ADA_MASTER", () => {
		expect(launchEnv({ ...request, role: "master" })).toEqual(["ADA_AGENT_NAME=star-lead"]);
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
		expect(line).not.toContain("ADA_PANE_KIND");
		expect(line).toContain(`'${ompCommand()}'`);
	});

	test("gnome-terminal uses --working-directory", () => {
		const gnome = buildLaunchSpecs(request, all).find(spec => spec.method === "gnome-terminal");
		expect(gnome?.args.slice(0, 4)).toEqual(["--working-directory=/work/star", "--", "sh", "-c"]);
		expect(gnome?.args[4]).toContain(`'${ompCommand()}'`);
	});

	test("pane kind maps spawn methods to control backends", () => {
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

	test("closeLead on a dead pid is idempotent", async () => {
		const none: Terminals = { kitty: false, wezterm: false, setsid: false, xdgTerminalExec: false, gnomeTerminal: false };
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
