import { describe, expect, test } from "bun:test";
import { checkTool } from "./index";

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
