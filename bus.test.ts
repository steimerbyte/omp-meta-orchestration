import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	agentStatus,
	claimIdName,
	claimName,
	clearPaused,
	inboxDir,
	isPaused,
	listEntries,
	masterId,
	matchesFrom,
	messageCount,
	pendingMessages,
	postMessage,
	readEntry,
	readJson,
	removeMessage,
	resolveEntry,
	setPaused,
	waitForMessage,
	waitForRegistration,
	writeEntry,
	writeJsonAtomic,
	type AgentEntry,
} from "./bus";

const dirs: string[] = [];

async function newBus(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "meta-bus-"));
	dirs.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function entry(name: string, overrides: Partial<AgentEntry> = {}): AgentEntry {
	return {
		name,
		role: "lead",
		project: "star",
		cwd: "/work/star",
		pid: process.ppid,
		startedAt: 1,
		heartbeat: 1,
		...overrides,
	};
}

describe("register", () => {
	test("writes atomically: no tmp files remain", async () => {
		const bus = await newBus();
		await writeJsonAtomic(join(bus, "probe.json"), { hello: "world" });
		expect(await readJson<{ hello: string }>(join(bus, "probe.json"))).toEqual({ hello: "world" });
		expect(await readdir(bus)).toEqual(["probe.json"]);
	});

	test("entry round trip and listing", async () => {
		const bus = await newBus();
		await writeEntry(bus, entry("lead-a"));
		await writeEntry(bus, entry("lead-b", { role: "master" }));
		expect((await readEntry(bus, "lead-a"))?.name).toBe("lead-a");
		expect((await listEntries(bus)).map(item => item.name).sort()).toEqual(["lead-a", "lead-b"]);
		expect(await listEntries(join(bus, "missing"))).toEqual([]);
	});

	test("status: ended beats pid, dead pid is dead, own pid is alive", async () => {
		expect(agentStatus(entry("x", { endedAt: 5 }))).toBe("ended");
		expect(agentStatus(entry("x", { pid: 999_999 }))).toBe("dead");
		expect(agentStatus(entry("x", { pid: process.pid }))).toBe("alive");
		expect(agentStatus(entry("x", { pid: process.ppid }))).toBe("alive");
	});

	test("claimName keeps the name unless a live other process owns it", async () => {
		expect(claimName("master", process.pid, undefined)).toBe("master");
		expect(claimName("master", process.pid, entry("master", { pid: process.ppid }))).toBe(`master-${process.pid}`);
		expect(claimName("master", process.pid, entry("master", { pid: 999_999 }))).toBe("master");
		expect(claimName("master", process.pid, entry("master", { pid: process.ppid, endedAt: 3 }))).toBe("master");
	});
});

describe("role ids", () => {
	test("six digits, stable per session, never reused by another session", async () => {
		const bus = await newBus();
		const seed = "/sessions/one.jsonl";
		const first = await claimIdName(bus, "master", seed);
		expect(first).toMatch(/^master-\d{6}$/);
		expect(first).toBe(`master-${masterId(seed)}`);

		// Resume: the same sessionFile keeps the id.
		await writeEntry(bus, entry(first, { role: "master", sessionFile: seed, pid: 999_999, endedAt: 5 }));
		expect(await claimIdName(bus, "master", seed)).toBe(first);

		// A foreign session (even dead) never inherits the id.
		await writeEntry(bus, entry(first, { role: "master", sessionFile: "/sessions/other.jsonl", pid: 999_999 }));
		const next = await claimIdName(bus, "master", seed);
		expect(next).toMatch(/^master-\d{6}$/);
		expect(next).not.toBe(first);
	});

	test("peers use their own prefix on the same hash slot", async () => {
		const bus = await newBus();
		const seed = "/sessions/peer.jsonl";
		expect(await claimIdName(bus, "peer", seed)).toBe(`peer-${masterId(seed)}`);
	});
});

describe("resolveEntry", () => {
	const entries = [entry("star-lead"), entry("star-critic"), entry("other")];

	test("a six-digit #id resolves to its master", () => {
		const masters = [entry("master-123456", { role: "master" })];
		expect(resolveEntry(masters, "#123456")).toEqual({ entry: masters[0]! });
		expect(resolveEntry(masters, "#123")).toEqual({ error: 'unknown agent "#123"' });
	});

	test("exact name wins over prefixes", () => {
		expect(resolveEntry(entries, "star-lead")).toEqual({ entry: entries[0]! });
		expect(resolveEntry(entries, "other")).toEqual({ entry: entries[2]! });
	});

	test("unique prefix resolves", () => {
		expect(resolveEntry(entries, "oth")).toEqual({ entry: entries[2]! });
	});

	test("ambiguous prefix and unknown name are errors", () => {
		const ambiguous = resolveEntry(entries, "star-");
		expect("error" in ambiguous && ambiguous.error).toContain("star-lead, star-critic");
		const unknown = resolveEntry(entries, "nope");
		expect("error" in unknown).toBe(true);
	});
});

describe("inbox", () => {
	test("post, peek, remove", async () => {
		const bus = await newBus();
		await postMessage(bus, { from: "master", to: "lead", body: "one" });
		const second = await postMessage(bus, { from: "master", to: "lead", body: "two", broadcast: true });
		const pending = await pendingMessages(bus, "lead");
		expect(pending.map(message => message.body).sort()).toEqual(["one", "two"]);
		expect(pending.find(message => message.body === "two")?.broadcast).toBe(true);
		expect(await messageCount(bus, "lead")).toBe(2);
		await removeMessage(bus, "lead", pending.find(message => message.body === "one")!.file);
		expect((await pendingMessages(bus, "lead")).map(message => message.id)).toEqual([second.id]);
		expect(await readdir(inboxDir(bus, "lead"))).toHaveLength(1);
	});

	test("interrupt kind round trips", async () => {
		const bus = await newBus();
		await postMessage(bus, { from: "master", to: "lead", body: "stop", kind: "interrupt" });
		expect((await pendingMessages(bus, "lead"))[0]?.kind).toBe("interrupt");
	});

	test("pause flag round trip", async () => {
		const bus = await newBus();
		expect(await isPaused(bus, "lead")).toBe(false);
		await setPaused(bus, "lead", "master");
		expect(await isPaused(bus, "lead")).toBe(true);
		await clearPaused(bus, "lead");
		expect(await isPaused(bus, "lead")).toBe(false);
	});

	test("missing inbox reads as empty", async () => {
		const bus = await newBus();
		expect(await pendingMessages(bus, "nobody")).toEqual([]);
		expect(await messageCount(bus, "nobody")).toBe(0);
	});

	test("matchesFrom accepts exact name and prefix", () => {
		const message = { id: "1", from: "star-lead", to: "master", body: "", ts: 1 };
		expect(matchesFrom(message, "star-lead")).toBe(true);
		expect(matchesFrom(message, "star")).toBe(true);
		expect(matchesFrom(message, "other")).toBe(false);
	});

	test("waitForMessage claims a matching message", async () => {
		const bus = await newBus();
		await postMessage(bus, { from: "other", to: "master", body: "skip me" });
		await postMessage(bus, { from: "star-lead", to: "master", body: "TERMOK" });
		const message = await waitForMessage(bus, "master", { from: "star-lead", timeoutMs: 1_000 });
		expect(message?.body).toBe("TERMOK");
		expect(await messageCount(bus, "master")).toBe(1);
		expect((await pendingMessages(bus, "master"))[0]?.body).toBe("skip me");
	});

	test("waitForMessage times out", async () => {
		const bus = await newBus();
		const started = Date.now();
		expect(await waitForMessage(bus, "master", { timeoutMs: 150 })).toBeUndefined();
		expect(Date.now() - started).toBeGreaterThanOrEqual(140);
	});

	test("waitForRegistration polls until the lead announces itself", async () => {
		const bus = await newBus();
		const pending = waitForRegistration(bus, "star-lead", 2_000);
		setTimeout(() => void writeEntry(bus, entry("star-lead")), 50);
		expect((await pending)?.name).toBe("star-lead");
	});
});
