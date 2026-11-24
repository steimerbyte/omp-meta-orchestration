import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type LaunchRequest,
	type Terminals,
	buildLaunchSpecs,
	closeLead,
	hasCommand,
	lastNumericLine,
	launchEnv,
	ompArgs,
	paneTextArgs,
	restartCommand,
} from "./terminal";

const all: Terminals = { wezterm: true, setsid: true, xdgTerminalExec: true, gnomeTerminal: true };

const request: LaunchRequest = {
	name: "star-lead",
	cwd: "/work/star",
	master: "master",
	role: "lead",
};

describe("launch specs", () => {
	test("wezterm cli is first and carries env + omp args", () => {
		const [first, second, third, fourth] = buildLaunchSpecs(
			{ ...request, model: "openai/gpt-5.2" },
			all,
		);
		expect(first?.method).toBe("wezterm-cli");
		expect(first?.capture).toBe(true);
		expect(first?.args.slice(0, 7)).toEqual(["cli", "spawn", "--new-window", "--cwd", "/work/star", "--", "sh"]);
		const line = first?.args[8] ?? "";
		expect(line).toContain("'ADA_ROLE=lead'");
		expect(line).toContain("'ADA_AGENT_NAME=star-lead'");
		expect(line).toContain("'ADA_MASTER=master'");
		expect(line).toContain("'omp' '--model' 'openai/gpt-5.2'");
		expect(line.endsWith("; exec sh")).toBe(true);
		expect(second?.command).toBe("setsid");
		expect(second?.args.slice(0, 4)).toEqual(["-f", "wezterm", "start", "--cwd"]);
		expect(second?.capture).toBe(false);
		expect(third?.method).toBe("xdg-terminal-exec");
		expect(fourth?.method).toBe("gnome-terminal");
	});

	test("fallbacks shrink with availability", () => {
		expect(buildLaunchSpecs(request, { ...all, wezterm: false }).map(spec => spec.method)).toEqual([
			"xdg-terminal-exec",
			"gnome-terminal",
		]);
		expect(
			buildLaunchSpecs(request, { wezterm: true, setsid: false, xdgTerminalExec: false, gnomeTerminal: true }).map(
				spec => spec.method,
			),
		).toEqual(["wezterm-cli", "gnome-terminal"]);
	});

	test("no terminal at all is a clear error", () => {
		expect(() =>
			buildLaunchSpecs(request, { wezterm: false, setsid: false, xdgTerminalExec: false, gnomeTerminal: false }),
		).toThrow("no terminal available");
	});

	test("master role gets no ADA_ROLE and no ADA_MASTER", () => {
		expect(launchEnv({ ...request, role: "master" })).toEqual(["ADA_AGENT_NAME=star-lead"]);
	});

	test("agentDir pins the bus root for the new pane", () => {
		expect(launchEnv({ ...request, agentDir: "/home/u/.omp/agent" })[0]).toBe(
			"PI_CODING_AGENT_DIR=/home/u/.omp/agent",
		);
	});

	test("restart command re-runs omp and submits", () => {
		const line = restartCommand({ ...request, sessionFile: "/s/session.jsonl" });
		expect(line).toContain("'omp' '--resume' '/s/session.jsonl'");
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

	test("xdg shell line quotes spaces and never relies on the caller's cwd", () => {
		const xdg = buildLaunchSpecs({ ...request, cwd: "/work/my project" }, all).find(
			spec => spec.method === "xdg-terminal-exec",
		);
		const line = xdg?.args[2] ?? "";
		expect(line.startsWith("cd '/work/my project' && ")).toBe(true);
		expect(line.endsWith("; exec sh")).toBe(true);
		expect(line).toContain("'ADA_AGENT_NAME=star-lead'");
		expect(line).toContain("'omp'");
	});

	test("gnome-terminal uses --working-directory", () => {
		const gnome = buildLaunchSpecs(request, all).find(spec => spec.method === "gnome-terminal");
		expect(gnome?.args.slice(0, 4)).toEqual(["--working-directory=/work/star", "--", "sh", "-c"]);
		expect(gnome?.args[4]).toContain("'omp'");
	});
});

describe("helpers", () => {
	test("lastNumericLine ignores wezterm warnings", () => {
		expect(lastNumericLine("warning: no mux\n\n27\n")).toBe("27");
		expect(lastNumericLine("no id here")).toBeUndefined();
	});

	test("closeLead on a dead pid is idempotent", async () => {
		const none: Terminals = { wezterm: false, setsid: false, xdgTerminalExec: false, gnomeTerminal: false };
		expect(await closeLead({ pid: 999_999 }, none)).toBe("pid 999999 already gone");
	});

	test("paneTextArgs reads the tail with get-text", () => {
		expect(paneTextArgs("68", 20)).toEqual(["cli", "get-text", "--pane-id", "68", "--start-line", "-20"]);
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
