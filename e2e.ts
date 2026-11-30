// Real end-to-end proof: bun e2e.ts
// Opens ONE visible terminal tab with an interactive OMP lead loaded from this
// checkout (Orca first, then kitty/wezterm), lets it register, sends it a bus
// message, waits for the auto-notify, reads its session JSONL, then closes the
// tab and removes its test entries.

import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	type AgentEntry,
	agentDir,
	agentsDir,
	agentStatus,
	busDir,
	clearPaused,
	isPaused,
	messageCount,
	setPaused,
	inboxDir,
	listEntries,
	postMessage,
	readEntry,
	waitForMessage,
	waitForRegistration,
} from "./bus";
import { readSessionTail, readSessionText, tailLines } from "./session";
import { type PaneKind, closeLead, paneKindOf, paneText, restartLead, spawnLead } from "./terminal";

const bus = busDir();
const name = `e2e-lead-${process.pid}`;
const master = `e2e-master-${process.pid}`;
// Inside the checkout: Orca resolves its workspace by path containment, and the
// finally block only ever deletes this subdirectory.
const cwd = join(import.meta.dir, `.e2e-${process.pid}`);
const extension = join(import.meta.dir, "index.ts");

const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);

let paneId: string | undefined;
let paneKind: PaneKind | undefined;
let sessionFile: string | undefined;
let ok = false;

async function paneTail(): Promise<string> {
	if (!paneId || !paneKind) return "(no pane)";
	try {
		return await paneText(paneId, paneKind, 25);
	} catch (error) {
		return `(pane read failed: ${(error as Error).message})`;
	}
}

try {
	await mkdir(cwd, { recursive: true });
	log(`bus ${bus}`);
	const spawnAt = Date.now();
	const outcome = await spawnLead({ name, cwd, master, role: "lead", agentDir: agentDir(), extension });
	paneId = outcome.paneId;
	paneKind = paneKindOf(outcome.method);
	log(`spawn: ${outcome.method} pane ${paneId ?? "(none)"} in ${Date.now() - spawnAt} ms`);

	const entry = await waitForRegistration(bus, name, 60_000);
	if (!entry) throw new Error("lead did not register within 60 s");
	sessionFile = entry.sessionFile;
	log(`registered: pid ${entry.pid}, pane ${entry.paneId ?? "-"}, session ${entry.sessionFile}`);

	const askedAt = Date.now();
	await postMessage(bus, {
		from: master,
		to: name,
		body: "Antworte mit genau dem Wort TERMOK. Keine Tools, kein Kommentar.",
	});
	log("message posted to the lead's inbox");

	const notify = await waitForMessage(bus, master, { from: name, timeoutMs: 240_000 });
	if (!notify) throw new Error(`no auto-notify within 240 s; pane tail:\n${await paneTail()}`);
	log(`auto-notify after ${Date.now() - askedAt} ms: ${notify.body}`);
	if (!notify.body.includes("TERMOK")) throw new Error(`lead answer has no TERMOK: ${notify.body}`);
	if (notify.kind !== "done" || !notify.body.includes("done")) throw new Error(`auto-notify is not a done message: ${JSON.stringify(notify)}`);

	const text = await readSessionText(entry.sessionFile ?? "");
	if (!text?.includes("TERMOK")) throw new Error(`session JSONL has no TERMOK; got: ${text ?? "(none)"}`);
	log("read: last assistant text from the session JSONL:");
	for (const line of tailLines(text, 3).split("\n")) log(`  | ${line}`);

	// status inputs: pause flag, interrupt round trip, session tail, pane text
	await setPaused(bus, name, master);
	if (!(await isPaused(bus, name))) throw new Error("pause flag was not set");
	await clearPaused(bus, name);
	const tail = await readSessionTail(entry.sessionFile ?? "", 5);
	if (!tail?.includes("TERMOK")) throw new Error(`tail has no TERMOK: ${tail ?? "(none)"}`);
	if (!entry.paneId || !entry.paneKind) throw new Error("lead registered without a controllable pane");
	const pane = await paneText(entry.paneId, entry.paneKind, 10);
	if (!pane) throw new Error("pane text is empty");
	await postMessage(bus, { from: master, to: name, body: "interrupt", kind: "interrupt" });
	const interruptDeadline = Date.now() + 10_000;
	while ((await messageCount(bus, name)) > 0) {
		if (Date.now() >= interruptDeadline) throw new Error("interrupt was not consumed");
		await Bun.sleep(100);
	}
	log(`status: pause flag ok, tail ${tail.split("\n").length} lines, pane ${pane.split("\n").length} lines, interrupt consumed`);

	// restart in-place: same pane, new omp process (the session file must exist now)
	const restartedAt = Date.now();
	const restart = await restartLead(
		{ paneId: entry.paneId, paneKind: entry.paneKind, pid: entry.pid },
		{ name, cwd, master, role: "lead", sessionFile: entry.sessionFile, agentDir: agentDir(), extension },
	);
	const restartDeadline = Date.now() + 60_000;
	let restarted: AgentEntry | undefined;
	for (;;) {
		const current = await readEntry(bus, name);
		if (current && current.pid !== entry.pid && agentStatus(current) === "alive") {
			restarted = current;
			break;
		}
		if (Date.now() >= restartDeadline) break;
		await Bun.sleep(200);
	}
	if (!restarted) throw new Error(`restart did not register a live lead; pane tail:\n${await paneTail()}`);
	if (restarted.paneId !== entry.paneId) throw new Error(`restart changed the pane: ${entry.paneId} -> ${restarted.paneId}`);
	log(`restart: ${restart.method} pane ${restarted.paneId}, pid ${restarted.pid} after ${Date.now() - restartedAt} ms`);

	const listed = (await listEntries(bus)).find(item => item.name === name);
	if (!listed || agentStatus(listed) !== "alive") throw new Error("list: lead missing or not alive");
	log(`list: ${listed.name} ${agentStatus(listed)} pid ${listed.pid} pane ${listed.paneId}`);

	const firstPane = paneId;
	const firstKind = paneKind;
	log(`close: ${await closeLead({ paneId: firstPane, paneKind: firstKind, pid: restarted.pid })}`);
	paneId = undefined;
	paneKind = undefined;
	const closeDeadline = Date.now() + 5_000;
	for (;;) {
		const current = await readEntry(bus, name);
		if (!current || agentStatus(current) !== "alive") break;
		if (Date.now() >= closeDeadline) throw new Error(`lead still alive after close: pid ${current.pid}`);
		await Bun.sleep(100);
	}

	const resumedAt = Date.now();
	const resumed = await spawnLead({
		name,
		cwd,
		master,
		role: "lead",
		sessionFile: restarted.sessionFile,
		agentDir: agentDir(),
		extension,
	});
	paneId = resumed.paneId;
	paneKind = paneKindOf(resumed.method);
	const resumeDeadline = Date.now() + 60_000;
	let again: AgentEntry | undefined;
	for (;;) {
		const current = await readEntry(bus, name);
		if (current && current.pid !== restarted.pid && agentStatus(current) === "alive") {
			again = current;
			break;
		}
		if (Date.now() >= resumeDeadline) break;
		await Bun.sleep(200);
	}
	if (!again) throw new Error("resume did not register a live lead");
	log(
		`resume: ${resumed.method} pane ${resumed.paneId ?? "-"}, pid ${again.pid} after ${Date.now() - resumedAt} ms, session ${again.sessionFile}`,
	);

	ok = true;
} catch (error) {
	log(`E2E error: ${(error as Error).message}`);
	log(`pane tail:\n${await paneTail()}`);
} finally {
	if (paneId) {
		try {
			const entry = await readEntry(bus, name);
			log(`close: ${await closeLead({ paneId, paneKind, pid: entry?.pid })}`);
		} catch (error) {
			log(`close failed: ${(error as Error).message}`);
		}
	}
	await rm(join(agentsDir(bus), `${name}.json`), { force: true });
	await rm(inboxDir(bus, master), { recursive: true, force: true });
	await rm(inboxDir(bus, name), { recursive: true, force: true });
	if (sessionFile) await rm(dirname(sessionFile), { recursive: true, force: true });
	await rm(cwd, { recursive: true, force: true });
	log(ok ? "E2E OK" : "E2E FAILED");
}

if (!ok) process.exit(1);
