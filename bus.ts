// File-based IRC bus shared by every OMP process.
// Register: <agentDir>/irc/agents/<name>.json
// Inbox:    <agentDir>/irc/inbox/<name>/<ts>-<id>.json
//
// Everything is written with tmp+rename, so a reader never sees a half file.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const HEARTBEAT_MS = 10_000;
export const POLL_MS = 200;

export interface AgentEntry {
	name: string;
	role: string;
	project: string;
	cwd: string;
	pid: number;
	paneId?: string;
	/** Which terminal owns paneId; control commands differ. */
	paneKind?: "orca" | "kitty" | "wezterm";
	sessionFile?: string;
	master?: string;
	/** ACP/headless session: a sent message cannot start a turn by itself. */
	acp?: boolean;
	/** Orca chat id; the master wakes this agent with `orca agent send`. */
	orcaSession?: string;
	startedAt: number;
	heartbeat: number;
	endedAt?: number;
}

export interface BusMessage {
	id: string;
	from: string;
	to: string;
	body: string;
	ts: number;
	broadcast?: boolean;
	kind?: "done" | "interrupt" | "promote";
}

export interface PendingMessage extends BusMessage {
	file: string;
}

export type AgentStatus = "alive" | "dead" | "ended";

export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".omp", "agent");
}

export function busDir(env: NodeJS.ProcessEnv = process.env): string {
	return join(agentDir(env), "irc");
}

export function agentsDir(bus: string): string {
	return join(bus, "agents");
}

export function inboxDir(bus: string, name: string): string {
	return join(bus, "inbox", name);
}

export function registerFile(bus: string, name: string): string {
	return join(agentsDir(bus), `${name}.json`);
}

export function newId(): string {
	return randomBytes(4).toString("hex");
}

/** tmp+rename in the target directory: readers see the old file or the new one. */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${newId()}.tmp`;
	await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	await rename(tmp, file);
}

export async function readJson<T>(file: string): Promise<T | undefined> {
	try {
		return JSON.parse(await readFile(file, "utf8")) as T;
	} catch {
		return undefined;
	}
}

export function isPidAlive(pid: number | undefined): boolean {
	if (!pid || pid <= 0) return false;
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function agentStatus(entry: AgentEntry): AgentStatus {
	if (entry.endedAt) return "ended";
	if (isPidAlive(entry.pid)) return "alive";
	return "dead";
}

/** Live masters on this bus. Exactly one by convention; a second means a duplicate. */
export function liveMasters(entries: AgentEntry[]): AgentEntry[] {
	return entries.filter(entry => entry.role === "master" && agentStatus(entry) === "alive");
}

/** Exact name, else a unique prefix. Ambiguity lists the candidates. */
export function resolveEntry(
	entries: AgentEntry[],
	target: string,
): { entry: AgentEntry } | { error: string } {
	// The display form of a master id: "#123456" addresses "master-123456".
	const wanted = /^#\d{6}$/.test(target) ? `master-${target.slice(1)}` : target;
	const exact = entries.find(entry => entry.name === wanted);
	if (exact) return { entry: exact };
	const matches = entries.filter(entry => entry.name.startsWith(wanted));
	if (matches.length === 1) return { entry: matches[0]! };
	if (matches.length > 1) {
		return { error: `"${wanted}" is ambiguous: ${matches.map(entry => entry.name).join(", ")}` };
	}
	return { error: `unknown agent "${wanted}"` };
}

/** Keep the wanted name unless a different live process already owns it. */
export function claimName(desired: string, pid: number, existing: AgentEntry | undefined): string {
	if (!existing || existing.pid === pid || agentStatus(existing) !== "alive") return desired;
	return `${desired}-${pid}`;
}

/** Reserved for masters and peers: bare name (legacy) or name-######. */
export const MASTER_NAME = /^master(-\d{6})?$/;
export const PEER_NAME = /^peer(-\d{6})?$/;

/** Stable six-digit master id derived from the session seed. */
export function masterId(seed: string): string {
	const digest = createHash("sha256").update(seed).digest();
	return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, "0");
}

/**
 * One id per session: --resume keeps it, a different session (dead or not)
 * never reuses it, so a stale id cannot point at another agent.
 */
export async function claimIdName(bus: string, prefix: "master" | "peer", seed: string): Promise<string> {
	const start = Number(masterId(seed));
	for (let offset = 0; offset < 1_000_000; offset++) {
		const name = `${prefix}-${String((start + offset) % 1_000_000).padStart(6, "0")}`;
		const existing = await readEntry(bus, name);
		if (!existing || existing.sessionFile === seed) return name;
	}
	throw new Error(`no free ${prefix} id after 1000000 probes`);
}

export async function readEntry(bus: string, name: string): Promise<AgentEntry | undefined> {
	const entry = await readJson<AgentEntry>(registerFile(bus, name));
	return entry && typeof entry.name === "string" ? entry : undefined;
}

export async function writeEntry(bus: string, entry: AgentEntry): Promise<void> {
	await writeJsonAtomic(registerFile(bus, entry.name), entry);
}

export async function listEntries(bus: string): Promise<AgentEntry[]> {
	let files: string[];
	try {
		files = await readdir(agentsDir(bus));
	} catch {
		return [];
	}
	const entries: AgentEntry[] = [];
	for (const file of files.filter(name => name.endsWith(".json")).sort()) {
		const entry = await readJson<AgentEntry>(join(agentsDir(bus), file));
		if (entry && typeof entry.name === "string" && entry.name === file.slice(0, -5)) entries.push(entry);
	}
	return entries;
}

export async function postMessage(
	bus: string,
	input: { from: string; to: string; body: string; broadcast?: boolean; kind?: "done" | "interrupt" | "promote" },
): Promise<BusMessage> {
	const message: BusMessage = {
		id: newId(),
		from: input.from,
		to: input.to,
		body: input.body,
		ts: Date.now(),
	};
	if (input.broadcast) message.broadcast = true;
	if (input.kind) message.kind = input.kind;
	await writeJsonAtomic(join(inboxDir(bus, input.to), `${message.ts}-${message.id}.json`), message);
	return message;
}

/** Inbox contents without consuming them (the poller deletes after sendMessage). */
export async function pendingMessages(bus: string, name: string): Promise<PendingMessage[]> {
	let files: string[];
	try {
		files = await readdir(inboxDir(bus, name));
	} catch {
		return [];
	}
	const pending: PendingMessage[] = [];
	for (const file of files.filter(entry => entry.endsWith(".json"))) {
		const message = await readJson<BusMessage>(join(inboxDir(bus, name), file));
		if (message && typeof message.body === "string") pending.push({ ...message, file });
	}
	return pending.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
}

export async function removeMessage(bus: string, name: string, file: string): Promise<void> {
	await rm(join(inboxDir(bus, name), file), { force: true });
}

export async function messageCount(bus: string, name: string): Promise<number> {
	try {
		const files = await readdir(inboxDir(bus, name));
		return files.filter(file => file.endsWith(".json")).length;
	} catch {
		return 0;
	}
}

export function pausedFile(bus: string, name: string): string {
	return join(bus, "paused", `${name}.json`);
}

/** Pause delivery: the lead's poller leaves messages in the inbox until unpaused. */
export async function setPaused(bus: string, name: string, by: string): Promise<void> {
	await writeJsonAtomic(pausedFile(bus, name), { pausedAt: Date.now(), by });
}

export async function clearPaused(bus: string, name: string): Promise<void> {
	await rm(pausedFile(bus, name), { force: true });
}

export async function isPaused(bus: string, name: string): Promise<boolean> {
	return Boolean(await readJson<{ pausedAt: number }>(pausedFile(bus, name)));
}

export function matchesFrom(message: BusMessage, from: string): boolean {
	return message.from === from || message.from.startsWith(from);
}

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

/** Rename-claim so two readers cannot deliver the same file twice by accident. */
async function claimMessage(bus: string, name: string, file: string): Promise<BusMessage | undefined> {
	const dir = inboxDir(bus, name);
	const claimed = join(dir, `${file}.claim-${process.pid}-${newId()}`);
	try {
		await rename(join(dir, file), claimed);
	} catch {
		return undefined;
	}
	try {
		return await readJson<BusMessage>(claimed);
	} finally {
		await rm(claimed, { force: true });
	}
}

/** Wait for the next inbox message, optionally only from one sender (name or prefix). */
export async function waitForMessage(
	bus: string,
	name: string,
	options: { from?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<BusMessage | undefined> {
	const deadline = Date.now() + (options.timeoutMs ?? 60_000);
	for (;;) {
		for (const pending of await pendingMessages(bus, name)) {
			if (options.from && !matchesFrom(pending, options.from)) continue;
			const claimed = await claimMessage(bus, name, pending.file);
			if (claimed && (!options.from || matchesFrom(claimed, options.from))) return claimed;
		}
		if (Date.now() >= deadline || options.signal?.aborted) return undefined;
		await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
	}
}

/** Poll the register until the lead announces itself (or the timeout hits). */
export async function waitForRegistration(
	bus: string,
	name: string,
	timeoutMs: number,
): Promise<AgentEntry | undefined> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const entry = await readEntry(bus, name);
		if (entry && agentStatus(entry) !== "dead") return entry;
		if (Date.now() >= deadline) return undefined;
		await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
	}
}
