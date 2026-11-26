import { describe, expect, test } from "bun:test";
import { checkLeadMessage, checkSpawnName, checkTool, leadRecipient } from "./index";

describe("subagent guard", () => {
	test("every action is refused for subagents", () => {
		for (const action of ["list", "spawn", "send", "wait", "read", "close", "resume"]) {
			expect(checkTool(action, "sub", { isLead: false })).toContain("main-session only");
			expect(checkTool(action, "sub", { isLead: true })).toContain("main-session only");
		}
	});
});

describe("master guard", () => {
	test("the master may use every action", () => {
		for (const action of ["list", "spawn", "send", "wait", "read", "close", "resume"]) {
			expect(checkTool(action, "main", { isLead: false })).toBeUndefined();
		}
		expect(checkTool("send", "main", { isLead: false, to: "all" })).toBeUndefined();
	});
});

describe("lead guard", () => {
	test("a lead may message and observe", () => {
		for (const action of ["list", "send", "wait", "read"]) {
			expect(checkTool(action, "main", { isLead: true })).toBeUndefined();
		}
	});

	test("a lead cannot spawn, resume or close", () => {
		for (const action of ["spawn", "resume", "close"]) {
			expect(checkTool(action, "main", { isLead: true })).toContain(`cannot ${action}`);
		}
	});

	test("only the master broadcasts", () => {
		expect(checkTool("send", "main", { isLead: true, to: "all" })).toContain("only the master");
		expect(checkTool("send", "main", { isLead: true, to: "star-lead" })).toBeUndefined();
	});
});

describe("lead recipient", () => {
	test('"master" means the own master, other targets stay literal', () => {
		expect(leadRecipient("master", "master-482913")).toBe("master-482913");
		expect(leadRecipient("master", undefined)).toBe("master");
		expect(leadRecipient("star-lead", "master-482913")).toBe("star-lead");
	});

	test("a lead may only message its own master", () => {
		expect(checkLeadMessage({ name: "master-482913", role: "master" }, "master-482913")).toBeUndefined();
		expect(checkLeadMessage({ name: "master-111111", role: "master" }, "master-482913")).toContain("master-482913");
		expect(checkLeadMessage({ name: "master-111111", role: "master" }, undefined)).toContain("none recorded");
		expect(checkLeadMessage({ name: "star-lead", role: "lead" }, "master-482913")).toBeUndefined();
	});
});

describe("spawn name", () => {
	test("master names are reserved and the master's own name is refused", () => {
		expect(checkSpawnName("master", "master-482913")).toContain("reserved");
		expect(checkSpawnName("master-123456", "master-482913")).toContain("reserved");
		expect(checkSpawnName("boss", "boss")).toContain("master's own name");
		expect(checkSpawnName("star-lead", "master-482913")).toBeUndefined();
	});
});
