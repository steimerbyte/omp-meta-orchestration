import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEntry } from "./bus";
import {
	checkControlTarget,
	checkLeadMessage,
	checkPromote,
	checkSpawnName,
	checkTool,
	effectiveRole,
	hasLeadMarker,
	hasMasterMarker,
	isAcpMode,
	markerRole,
	masterRecipient,
} from "./index";

const agent = (name: string, role: string, extra: Partial<AgentEntry> = {}): AgentEntry => ({
	name,
	role,
	project: "p",
	cwd: "/p",
	pid: process.pid,
	startedAt: 0,
	heartbeat: 0,
	...extra,
});

describe("subagent guard", () => {
	test("every action is refused for subagents", () => {
		for (const action of ["list", "spawn", "send", "wait", "read", "close", "resume"]) {
			expect(checkTool(action, "sub", { role: "master" })).toContain("main-session only");
			expect(checkTool(action, "sub", { role: "lead" })).toContain("main-session only");
		}
	});
});

describe("master guard", () => {
	test("the master may use every action", () => {
		for (const action of ["list", "spawn", "send", "wait", "read", "close", "resume", "promote"]) {
			expect(checkTool(action, "main", { role: "master" })).toBeUndefined();
		}
		expect(checkTool("promote", "main", { role: "master", target: "khador" })).toBeUndefined();
		expect(checkTool("send", "main", { role: "master", to: "all" })).toBeUndefined();
	});
});

describe("non-master guard", () => {
	test("a lead and a peer may message and observe", () => {
		for (const role of ["lead", "peer"]) {
			for (const action of ["list", "send", "wait", "read", "status", "tail"]) {
				expect(checkTool(action, "main", { role })).toBeUndefined();
			}
		}
	});

	test("neither may spawn, resume or close", () => {
		for (const role of ["lead", "peer"]) {
			for (const action of ["spawn", "resume", "close", "restart", "interrupt", "pause", "unpause"]) {
				expect(checkTool(action, "main", { role, target: "star-lead" })).toContain(`a ${role} cannot ${action}`);
			}
		}
	});

	test("only the master broadcasts", () => {
		for (const role of ["lead", "peer"]) {
			expect(checkTool("send", "main", { role, to: "all" })).toContain("only the master");
			expect(checkTool("send", "main", { role, to: "star-lead" })).toBeUndefined();
		}
	});
});

describe("master recipient", () => {
	test("a lead resolves to its own master, other targets stay literal", () => {
		expect(masterRecipient("master", "master-482913", [])).toBe("master-482913");
		expect(masterRecipient("star-lead", "master-482913", [])).toBe("star-lead");
	});

	test("a peer resolves to the one live master", () => {
		const entries = [agent("master-482913", "master"), agent("peer-111111", "peer")];
		expect(masterRecipient("master", undefined, entries)).toBe("master-482913");
	});

	test("a missing or duplicated master is an error", () => {
		expect(() => masterRecipient("master", undefined, [agent("peer-111111", "peer")])).toThrow("no live master");
		expect(() => masterRecipient("master", undefined, [agent("master-111111", "master", { pid: 999_999 })])).toThrow(
			"no live master",
		);
		const two = [agent("master-111111", "master"), agent("master-222222", "master")];
		expect(() => masterRecipient("master", undefined, two)).toThrow("ambiguous");
	});

	test("a lead may only message its own master", () => {
		expect(checkLeadMessage({ name: "master-482913", role: "master" }, "master-482913")).toBeUndefined();
		expect(checkLeadMessage({ name: "master-111111", role: "master" }, "master-482913")).toContain("master-482913");
		expect(checkLeadMessage({ name: "master-111111", role: "master" }, undefined)).toContain("none recorded");
		expect(checkLeadMessage({ name: "star-lead", role: "lead" }, "master-482913")).toBeUndefined();
	});
});

describe("effective role", () => {
	test("the master role is a singleton", () => {
		const other = agent("master-111111", "master", { pid: 4242 });
		expect(effectiveRole("master", [], process.pid).role).toBe("master");
		expect(effectiveRole("master", [other], process.pid)).toEqual({ role: "peer", otherMaster: other });
		expect(effectiveRole("master", [other], 4242).role).toBe("master");
		expect(effectiveRole("peer", [other], process.pid).role).toBe("peer");
		expect(effectiveRole("lead", [], process.pid).role).toBe("lead");
	});
});

describe("markers", () => {
	test("a MASTER file in the cwd marks the session as master", async () => {
		const dir = await mkdtemp(join(tmpdir(), "omp-master-"));
		try {
			expect(await hasMasterMarker(dir)).toBe(false);
			await writeFile(join(dir, "MASTER"), "");
			expect(await hasMasterMarker(dir)).toBe(true);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("a LEAD file in the cwd marks the session as lead", async () => {
		const dir = await mkdtemp(join(tmpdir(), "omp-lead-"));
		try {
			expect(await hasLeadMarker(dir)).toBe(false);
			await writeFile(join(dir, "LEAD"), "");
			expect(await hasLeadMarker(dir)).toBe(true);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("only the master marker is blocked by a living master; the lead marker always claims", () => {
		const other = agent("master-111111", "master", { pid: 4242 });
		const peer = agent("peer-222222", "peer", { pid: 5555 });
		expect(markerRole("master", [], process.pid)).toBe("master");
		expect(markerRole("master", [other], process.pid)).toBeUndefined();
		expect(markerRole("master", [other], 4242)).toBe("master");
		expect(markerRole("lead", [], process.pid)).toBe("lead");
		expect(markerRole("lead", [other, peer], process.pid)).toBe("lead");
		expect(markerRole(undefined, [], process.pid)).toBeUndefined();
	});
});

describe("control target", () => {
	test("only spawned workers are controlled", () => {
		expect(checkControlTarget("peer-111111", "peer")).toContain("not a spawned lead");
		expect(checkControlTarget("master-111111", "master")).toContain("not a spawned lead");
		expect(checkControlTarget("star-lead", "lead")).toBeUndefined();
		expect(checkControlTarget("worker-1", "worker")).toBeUndefined();
	});
});

describe("spawn name", () => {
	test("master and peer ids are reserved and the master's own name is refused", () => {
		expect(checkSpawnName("master", "master-482913")).toContain("reserved");
		expect(checkSpawnName("master-123456", "master-482913")).toContain("reserved");
		expect(checkSpawnName("peer-123456", "master-482913")).toContain("reserved");
		expect(checkSpawnName("boss", "boss")).toContain("master's own name");
		expect(checkSpawnName("star-lead", "master-482913")).toBeUndefined();
	});
});

describe("acp mode", () => {
	test("the subcommand and --mode select ACP; a prompt and the TUI do not", () => {
		expect(isAcpMode(["bun", "/$bunfs/root/omp-linux-x64", "acp", "--plugin-dir", "/p"])).toBe(true);
		expect(isAcpMode(["omp", "acp", "--plugin-dir", "/p"])).toBe(true);
		expect(isAcpMode(["omp", "--mode=acp"])).toBe(true);
		expect(isAcpMode(["omp", "--mode", "acp"])).toBe(true);
		expect(isAcpMode(["omp", "--model", "x", "hello"])).toBe(false);
		expect(isAcpMode(["omp", "--mode", "rpc"])).toBe(false);
	});
});

describe("promote", () => {
	test("only the master or the target session promotes", () => {
		expect(checkPromote({ name: "khador", role: "peer" }, { name: "master-111111", role: "master" })).toBeUndefined();
		expect(checkPromote({ name: "khador", role: "peer" }, { name: "khador", role: "peer" })).toBeUndefined();
		expect(checkPromote({ name: "master-222222", role: "master" }, { name: "master-111111", role: "master" })).toContain("already the master");
		expect(checkPromote({ name: "khador", role: "peer" }, { name: "star-lead", role: "lead" })).toBe("only the master (or the session itself) can promote");
	});
});
