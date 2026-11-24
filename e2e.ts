// Real end-to-end proof: bun e2e.ts
// Opens ONE WezTerm window with an interactive OMP lead loaded from this
// checkout, lets it register, sends it a bus message, waits for the auto-notify,
// reads its session JSONL, then closes the pane and removes its test entries.

import { execFileSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	type AgentEntry,
	agentDir,
	agentsDir,
	agentStatus,
	busDir,
	inboxDir,
	listEntries,
	postMessage,
	readEntry,
	waitForMessage,
	waitForRegistration,
} from "./bus";
import { readSessionText, tailLines } from "./session";
import { closeLead, spawnLead } from "./terminal";

const bus = busDir();
const name = `e2e-lead-${process.pid}`;
const master = `e2e-master-${process.pid}`;
const cwd = join(tmpdir(), `meta-e2e-${Date.now()}`);
const extension = join(import.meta.dir, "index.ts");

const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);

let paneId: string | undefined;
let sessionFile: string | undefined;
let ok = false;

function paneTail(): string {
	if (!paneId) return "(no pane)";
	try {
		return execFileSync("wezterm", ["cli", "get-text", "--pane-id", paneId, "--start-line", "-25"], {
			encoding: "utf8",
			timeout: 5_000,
		}).trim();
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
	if (!notify) throw new Error(`no auto-notify within 240 s; pane tail:\n${paneTail()}`);
	log(`auto-notify after ${Date.now() - askedAt} ms: ${notify.body}`);
	if (!notify.body.includes("TERMOK")) throw new Error(`lead answer has no TERMOK: ${notify.body}`);
	if (notify.kind !== "done" || !notify.body.includes("done")) throw new Error(`auto-notify is not a done message: ${JSON.stringify(notify)}`);

	const text = await readSessionText(entry.sessionFile ?? "");
	if (!text?.includes("TERMOK")) throw new Error(`session JSONL has no TERMOK; got: ${text ?? "(none)"}`);
	log("read: last assistant text from the session JSONL:");
	for (const line of tailLines(text, 3).split("\n")) log(`  | ${line}`);

	const listed = (await listEntries(bus)).find(item => item.name === name);
	if (!listed || agentStatus(listed) !== "alive") throw new Error("list: lead missing or not alive");
	log(`list: ${listed.name} ${agentStatus(listed)} pid ${listed.pid} pane ${listed.paneId}`);

	const firstPane = paneId;
	log(`close: ${await closeLead({ paneId: firstPane, pid: entry.pid })}`);
	paneId = undefined;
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
		sessionFile: entry.sessionFile,
		agentDir: agentDir(),
		extension,
	});
	paneId = resumed.paneId;
	const resumeDeadline = Date.now() + 60_000;
	let again: AgentEntry | undefined;
	for (;;) {
		const current = await readEntry(bus, name);
		if (current && current.pid !== entry.pid && agentStatus(current) === "alive") {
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
	log(`pane tail:\n${paneTail()}`);
} finally {
	if (paneId) {
		try {
			const entry = await readEntry(bus, name);
			log(`close: ${await closeLead({ paneId, pid: entry?.pid })}`);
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
