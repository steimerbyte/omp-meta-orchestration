// Meta-orchestration: a master session spawns visible OMP leads (own terminal,
// own context, own session file) and talks to them over the file bus in bus.ts.
// Subagents never take part; each action is guarded against them.

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import {
	type AgentEntry,
	type BusMessage,
	HEARTBEAT_MS,
	MASTER_NAME,
	POLL_MS,
	agentDir,
	agentStatus,
	busDir,
	claimMasterName,
	claimName,
	listEntries,
	clearPaused,
	messageCount,
	pendingMessages,
	isPaused,
	postMessage,
	readEntry,
	removeMessage,
	resolveEntry,
	setPaused,
	waitForMessage,
	waitForRegistration,
	writeEntry,
} from "./bus";
import { capLine, lastAssistantLine, readSessionTail, readSessionText, tailLines } from "./session";
import {
	type PaneKind,
	closeLead,
	detectTerminals,
	hostPaneKind,
	paneText,
	restartLead,
	spawnLead,
} from "./terminal";

/** Env var a spawned lead reads its own terminal id from, per backend. */
const PANE_ENV: Record<PaneKind, string> = {
	orca: "ORCA_TERMINAL_HANDLE",
	kitty: "KITTY_WINDOW_ID",
	wezterm: "WEZTERM_PANE",
};

const ACTIONS = [
	"list",
	"spawn",
	"send",
	"wait",
	"read",
	"close",
	"restart",
	"resume",
	"status",
	"interrupt",
	"tail",
	"pause",
	"unpause",
] as const;

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const DEFAULT_WAIT_MS = 60_000;
const HELLO_TIMEOUT_MS = 30_000;
const TURN_TIMEOUT_MS = 300_000;
const DEFAULT_READ_LINES = 40;
const NOTIFY_MAX = 200;
const CONTINUATION_PROMPT =
	"Du wurdest neu gestartet. Setze deine letzte Aufgabe fort. Wenn du fertig bist, gib dein finales Ergebnis aus; die Orchestration wird benachrichtigt.";

const ACTION_GLYPHS: Record<string, string> = {
	list: "\u{F03A}",
	spawn: "\u{F135}",
	send: "\u{F1D8}",
	wait: "\u{F01C}",
	read: "\u{F02D}",
	close: "\u{F00D}",
	restart: "\u{F01E}",
	resume: "\u{F021}",
	status: "\u{F201}",
	interrupt: "\u{F04D}",
	tail: "\u{F0CA}",
	pause: "\u{F04C}",
	unpause: "\u{F04B}",
};

const ROLE_GLYPHS: Record<string, string> = {
	master: "♛", // U+265B, safe in every font
	lead: "\u{F0C0}", // users
};

const render = (details: unknown, text: string) => ({ content: [{ type: "text" as const, text }], details });

interface Self {
	name: string;
	role: string;
	bus: string;
	master?: string;
}

/**
 * Guards are pure so they are testable: subagents never touch the bus, and a
 * lead may message but not create, close or resume other agents.
 */
export function checkTool(
	action: string,
	agentKind: string,
	options: { isLead: boolean; to?: string },
): string | undefined {
	if (agentKind !== "main") return "meta_orchestration is main-session only; subagents cannot orchestrate leads";
	if (!options.isLead) return undefined;
	if (["spawn", "resume", "close", "restart", "interrupt", "pause", "unpause"].includes(action)) return `a lead cannot ${action} other agents`;
	if (action === "send" && options.to === "all") return "only the master can broadcast to all";
	return undefined;
}

/** A lead writing to "master" means its own master, never another one. */
export function leadRecipient(to: string, ownMaster: string | undefined): string {
	return to === "master" && ownMaster ? ownMaster : to;
}

export function checkLeadMessage(
	target: { name: string; role: string },
	ownMaster: string | undefined,
): string | undefined {
	if (target.role !== "master" || target.name === ownMaster) return undefined;
	return `a lead may only message its own master (${ownMaster ?? "none recorded"})`;
}

export function checkSpawnName(name: string, masterName: string): string | undefined {
	if (!NAME_PATTERN.test(name)) return `invalid lead name "${name}"`;
	if (MASTER_NAME.test(name)) return `"${name}" is reserved for masters`;
	if (name === masterName) return "cannot spawn a lead with the master's own name";
	return undefined;
}

export default function metaOrchestration(pi: ExtensionAPI) {
	const z = pi.zod;
	pi.setLabel("Meta-Orchestration");

	let self: Self | undefined;
	let heartbeat: NodeJS.Timeout | undefined;
	let poller: NodeJS.Timeout | undefined;
	let polling = false;
	// The lead-side poller aborts a running turn with this context.
	let uiCtx: { abort(): void } | undefined;
	// A blocking `wait` pauses the poller so the same message is not delivered twice.
	let waiting = 0;

	const env = (key: string): string | undefined => process.env[key]?.trim() || undefined;

	async function ensureSelf(ctx: {
		cwd: string;
		sessionManager: { getSessionFile(): string | undefined };
	}): Promise<Self> {
		if (self) return self;
		const bus = busDir();
		const role = env("ADA_ROLE") ?? "master";
		const explicit = env("ADA_AGENT_NAME");
		const desired =
			role === "master"
				? explicit && explicit !== "master"
					? explicit
					: await claimMasterName(bus, ctx.sessionManager.getSessionFile() ?? `pid:${process.pid}`)
				: explicit ?? "lead";
		const name = claimName(desired, process.pid, await readEntry(bus, desired));
		// A spawn tag wins; a hand-started session detects its own terminal.
		const tagged = env("ADA_PANE_KIND");
		const paneKind = tagged && Object.hasOwn(PANE_ENV, tagged) ? (tagged as PaneKind) : hostPaneKind();
		const paneId = paneKind ? env(PANE_ENV[paneKind]) : undefined;
		await writeEntry(bus, {
			name,
			role,
			project: basename(ctx.cwd),
			cwd: ctx.cwd,
			pid: process.pid,
			paneId,
			paneKind,
			sessionFile: ctx.sessionManager.getSessionFile(),
			master: env("ADA_MASTER"),
			startedAt: Date.now(),
			heartbeat: Date.now(),
		});
		self = { name, role, bus, master: env("ADA_MASTER") };
		return self;
	}

	function warn(message: string): void {
		pi.logger.warn(`meta_orchestration: ${message}`);
	}

	async function beat(me: Self): Promise<void> {
		const current = await readEntry(me.bus, me.name);
		if (!current || current.pid !== process.pid) return; // name was taken over
		await writeEntry(me.bus, { ...current, heartbeat: Date.now() });
	}

	function startHeartbeat(me: Self): void {
		if (heartbeat) return;
		heartbeat = setInterval(() => void beat(me).catch(() => {}), HEARTBEAT_MS);
		heartbeat.unref?.();
	}

	async function deliver(me: Self): Promise<void> {
		if (polling || waiting > 0) return;
		polling = true;
		try {
			if (await isPaused(me.bus, me.name)) return;
			for (const message of await pendingMessages(me.bus, me.name)) {
				if (message.kind === "interrupt") {
					await removeMessage(me.bus, me.name, message.file);
					uiCtx?.abort();
					continue;
				}
				pi.sendMessage(
					{ customType: "meta_orchestration", content: `\u{F0E0} ${message.from} → ${me.name}: ${message.body}`, display: true },
					{ triggerTurn: true, deliverAs: "nextTurn" },
				);
				// at-least-once: delivered, then removed; a crash in between duplicates.
				await removeMessage(me.bus, me.name, message.file);
			}
		} finally {
			polling = false;
		}
	}

	function startPoller(me: Self): void {
		if (poller) return;
		void deliver(me).catch(() => {});
		poller = setInterval(() => void deliver(me).catch(() => {}), POLL_MS);
		poller.unref?.();
	}

	function stopTimers(): void {
		clearInterval(heartbeat);
		clearInterval(poller);
		heartbeat = undefined;
		poller = undefined;
	}

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		uiCtx = ctx;
		try {
			const me = await ensureSelf(ctx);
			if (ctx.hasUI) {
				const label =
					me.role === "master"
						? me.name.replace(/^master-(\d{6})$/, "master #$1")
						: `lead: ${me.name}`;
				ctx.ui.setStatus("meta-role", `${ROLE_GLYPHS[me.role] ?? ""} ${label}`);
			}
			startHeartbeat(me);
			startPoller(me);
		} catch (error) {
			warn(`register failed: ${(error as Error).message}`);
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (ctx.agent.kind !== "main" || !self) return;
		stopTimers();
		const me = self;
		try {
			const current = await readEntry(me.bus, me.name);
			if (current && current.pid === process.pid) {
				await writeEntry(me.bus, { ...current, heartbeat: Date.now(), endedAt: Date.now() });
			}
		} catch (error) {
			warn(`shutdown failed: ${(error as Error).message}`);
		}
	});

	// Lead -> master one-liner on a terminal turn end (auto continuation is not terminal).
	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind !== "main" || !self || self.role === "master") return;
		if (event.willContinue === true || event.awaitingAsyncWork === true) return;
		const master = self.master ?? env("ADA_MASTER");
		if (!master || master === self.name) return;
		const line = lastAssistantLine(event.messages);
		const body = capLine(`[${self.role}] ${self.name} done${line ? ` — ${line}` : ""}`, NOTIFY_MAX);
		const me = self;
		void postMessage(me.bus, { from: me.name, to: master, body, kind: "done" }).catch(() => {});
	});

	const need = (value: string | undefined, message: string): string => {
		if (!value?.trim()) throw new Error(message);
		return value.trim();
	};

	const mustResolve = (entries: AgentEntry[], target: string): AgentEntry => {
		const resolved = resolveEntry(entries, target);
		if ("error" in resolved) throw new Error(resolved.error);
		return resolved.entry;
	};

	const requireDir = async (cwd: string): Promise<string> => {
		const absolute = resolve(cwd);
		const info = await stat(absolute).catch(() => undefined);
		if (!info?.isDirectory()) throw new Error(`cwd does not exist: ${absolute}`);
		return absolute;
	};

	const parameters = z.object({
		action: z.enum([...ACTIONS]).describe("Operation to run"),
		name: z.string().optional().describe("spawn/resume: lead name"),
		cwd: z.string().optional().describe("spawn/resume: working directory (default: the lead's recorded cwd)"),
		prompt: z.string().optional().describe("spawn: briefing sent over the bus"),
		wait: z.enum(["hello", "turn"]).optional().describe("spawn: wait for registration ('hello') or also the first turn ('turn')"),
		model: z.string().optional().describe("spawn: model for the lead"),
		role: z.string().optional().describe("spawn: ADA_ROLE, default 'lead'"),
		to: z.string().optional().describe("send: recipient name, unique prefix, or 'all' (master only)"),
		text: z.string().optional().describe("send: message body"),
		from: z.string().optional().describe("wait: only messages from this sender or prefix"),
		timeoutMs: z.number().optional().describe("wait: timeout, default 60000"),
		target: z.string().optional().describe("read/close/restart/status/interrupt/tail/pause/unpause: agent name or unique prefix"),
		lines: z.number().optional().describe("read/tail: trailing lines, default 40"),
		source: z.enum(["session", "pane"]).optional().describe("tail: session JSONL (default) or the visible terminal pane"),
	});

	// The schema type must be passed explicitly: registerTool loses it to `unknown`
	// when it infers TParams from a zod-shim object literal.
	pi.registerTool<typeof parameters>({
		name: "meta_orchestration",
		label: "Meta-Orchestration",
		description:
			"Meta-orchestration: spawn OMP leads as visible terminal windows and exchange messages over a file-based IRC bus. Actions: list, spawn, send, wait, read, close, restart, resume, status, interrupt, tail, pause, unpause. Leads have their own context, session file and terminal. This is not for task subagents. Each master has a six-digit id (master-######, shown as #######); a lead may only address its own master.",
		approval: "exec",
		loadMode: "essential",
		parameters,
		renderCall(args, _options, theme) {
			const target = args.to ?? args.name ?? args.target ?? "";
			const glyph = ACTION_GLYPHS[args.action] ?? "";
			return {
				render: () => [theme.fg("accent", `${glyph} ${args.action}${target ? ` → ${target}` : ""}`)],
			};
		},
		renderResult(result, options, theme) {
			const text = result.content?.find((part: { type: string; text?: string }) => part.type === "text")?.text ?? "";
			const lines = text.split("\n");
			const shown = options.expanded ? lines : lines.slice(0, 3);
			return { render: () => shown.map(line => theme.fg("muted", line)) };
		},
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const isLead = Boolean(env("ADA_ROLE"));
			const denied = checkTool(params.action, ctx.agent.kind, { isLead, to: params.to });
			if (denied) throw new Error(denied);
			const me = await ensureSelf(ctx);

			switch (params.action) {
				case "list": {
					const entries = (await listEntries(me.bus)).sort((a, b) => a.startedAt - b.startedAt);
					const rows = [];
					for (const entry of entries) {
						rows.push({
							...entry,
							status: agentStatus(entry),
							inbox: await messageCount(me.bus, entry.name),
							heartbeatAgeMs: Math.max(0, Date.now() - entry.heartbeat),
						});
					}
					const text =
						rows
							.map(
								row =>
									`${row.name}\t${row.master ? `${row.role}@${row.master}` : row.role}\t${row.project}\tpid ${row.pid}\t${row.paneId ? `pane ${row.paneId}` : "no pane"}\t${row.status}\thb ${Math.round(row.heartbeatAgeMs / 1000)}s\tinbox ${row.inbox}`,
							)
							.join("\n") || "no agents registered yet";
					return render({ agents: rows }, `\u{F03A} ${text}`);
				}

				case "spawn": {
					const name = need(params.name, "spawn needs a name");
					const deniedName = checkSpawnName(name, me.name);
					if (deniedName) throw new Error(deniedName);
					const cwd = await requireDir(need(params.cwd, "spawn needs cwd"));
					const existing = await readEntry(me.bus, name);
					if (existing && agentStatus(existing) === "alive") {
						throw new Error(`agent "${name}" is already running (pid ${existing.pid}); close it first`);
					}
					const outcome = await spawnLead({
						name,
						cwd,
						master: me.name,
						role: params.role ?? "lead",
						model: params.model,
						agentDir: agentDir(),
						extension: env("META_ORCHESTRATION_EXTENSION"),
					});
					const briefing = params.prompt ?? CONTINUATION_PROMPT;
					await postMessage(me.bus, { from: me.name, to: name, body: briefing });
					let registered: AgentEntry | undefined;
					if (params.wait === "hello" || params.wait === "turn") {
						registered = await waitForRegistration(me.bus, name, HELLO_TIMEOUT_MS);
					}
					let firstTurn: BusMessage | undefined;
					if (params.wait === "turn") {
						waiting++;
						try {
							firstTurn = await waitForMessage(me.bus, me.name, {
								from: name,
								timeoutMs: TURN_TIMEOUT_MS,
								signal,
							});
						} finally {
							waiting--;
						}
					}
					const parts = [`\u{F135} spawned ${name} via ${outcome.method}`];
					if (outcome.paneId) parts.push(`pane ${outcome.paneId}`);
					parts.push("briefing queued");
					if (params.wait === "hello") parts.push(registered ? "registered" : "not registered yet");
					if (params.wait === "turn") parts.push(firstTurn ? "first turn done" : "first turn not seen");
					return render(
						{
							name,
							cwd,
							method: outcome.method,
							paneId: outcome.paneId ?? null,
							registered: registered ?? null,
							promptSent: true,
						},
						parts.join(", "),
					);
				}

				case "send": {
					const to = need(params.to, "send needs to");
					const body = need(params.text, "send needs text");
					const entries = await listEntries(me.bus);
					if (to === "all") {
						const targets = entries.filter(
							entry => entry.name !== me.name && entry.role !== "master" && agentStatus(entry) === "alive",
						);
						if (targets.length === 0) throw new Error("no live leads to broadcast to");
						for (const target of targets) {
							await postMessage(me.bus, { from: me.name, to: target.name, body, broadcast: true });
						}
						return render(
							{ to: "all", recipients: targets.map(target => target.name) },
							`\u{F0A1} broadcast → ${targets.map(target => target.name).join(", ")}`,
						);
					}
					const recipient = isLead ? leadRecipient(to, me.master) : to;
					const entry = mustResolve(entries, recipient);
					if (isLead) {
						const foreign = checkLeadMessage(entry, me.master);
						if (foreign) throw new Error(foreign);
					}
					const status = agentStatus(entry);
					if (status !== "alive") {
						throw new Error(
							`agent "${entry.name}" is ${status}; resume it with meta_orchestration({action:"resume", name:"${entry.name}"})`,
						);
					}
					const message = await postMessage(me.bus, { from: me.name, to: entry.name, body });
					return render({ id: message.id, from: me.name, to: entry.name, ts: message.ts }, `\u{F1D8} ${me.name} → ${entry.name} (${message.id})`);
				}

				case "wait": {
					const timeoutMs = params.timeoutMs ?? DEFAULT_WAIT_MS;
					waiting++;
					let message: BusMessage | undefined;
					try {
						message = await waitForMessage(me.bus, me.name, { from: params.from, timeoutMs, signal });
					} finally {
						waiting--;
					}
					if (!message) return render({ message: null, timedOut: true, timeoutMs }, `\u{F017} no message within ${timeoutMs} ms`);
					return render({ message }, `\u{F01C} ${message.from} → ${me.name}: ${message.body}`);
				}

				case "read": {
					const target = mustResolve(await listEntries(me.bus), need(params.target, "read needs a target"));
					if (!target.sessionFile) throw new Error(`no session file recorded for "${target.name}"`);
					const text = await readSessionText(target.sessionFile);
					if (!text) {
						return render(
							{ target: target.name, sessionFile: target.sessionFile, text: "" },
							`\u{F016} no assistant text in ${target.sessionFile}`,
						);
					}
					const tail = tailLines(text, params.lines ?? DEFAULT_READ_LINES);
					return render({ target: target.name, sessionFile: target.sessionFile, text: tail }, `\u{F02D} ${target.name}\n${tail}`);
				}

				case "close": {
					const entry = mustResolve(await listEntries(me.bus), need(params.target, "close needs a target"));
					if (entry.name === me.name) throw new Error("refusing to close the calling session");
					const how = await closeLead(
						{ paneId: entry.paneId, paneKind: entry.paneKind, pid: entry.pid },
						detectTerminals(),
					);
					const current = await readEntry(me.bus, entry.name);
					if (current) await writeEntry(me.bus, { ...current, heartbeat: Date.now(), endedAt: Date.now() });
					return render({ target: entry.name, how }, `\u{F00D} closed ${entry.name}: ${how}`);
				}

				case "restart": {
					const entry = mustResolve(await listEntries(me.bus), need(params.target, "restart needs a target"));
					if (entry.name === me.name) throw new Error("refusing to restart the calling session");
					const cwd = await requireDir(params.cwd ?? entry.cwd);
					const request = {
						name: entry.name,
						cwd,
						master: me.name,
						role: entry.role === "master" ? "master" : entry.role,
						sessionFile: entry.sessionFile,
						agentDir: agentDir(),
						extension: env("META_ORCHESTRATION_EXTENSION"),
					};
					const outcome =
						agentStatus(entry) === "alive"
							? await restartLead(
									{ paneId: entry.paneId, paneKind: entry.paneKind, pid: entry.pid },
									request,
									detectTerminals(),
								)
							: await spawnLead(request);
					await postMessage(me.bus, { from: me.name, to: entry.name, body: CONTINUATION_PROMPT });
					const parts = [`\u{F01E} restarted ${entry.name} via ${outcome.method}`];
					if (outcome.paneId) parts.push(`pane ${outcome.paneId}`);
					return render(
						{ name: entry.name, cwd, method: outcome.method, paneId: outcome.paneId ?? null, sessionFile: entry.sessionFile },
						parts.join(", "),
					);
				}

				case "resume": {
					const name = need(params.name, "resume needs a name");
					const entry = mustResolve(await listEntries(me.bus), name);
					if (agentStatus(entry) === "alive") throw new Error(`agent "${entry.name}" is still running (pid ${entry.pid})`);
					if (!entry.sessionFile) throw new Error(`no session file recorded for "${entry.name}"`);
					const cwd = await requireDir(params.cwd ?? entry.cwd);
					const outcome = await spawnLead({
						name: entry.name,
						cwd,
						master: me.name,
						role: entry.role === "master" ? "master" : entry.role,
						sessionFile: entry.sessionFile,
						agentDir: agentDir(),
						extension: env("META_ORCHESTRATION_EXTENSION"),
					});
					await postMessage(me.bus, { from: me.name, to: entry.name, body: CONTINUATION_PROMPT });
					const parts = [`\u{F021} resumed ${entry.name} via ${outcome.method}`];
					if (outcome.paneId) parts.push(`pane ${outcome.paneId}`);
					return render(
						{ name: entry.name, cwd, method: outcome.method, paneId: outcome.paneId ?? null, sessionFile: entry.sessionFile },
						parts.join(", "),
					);
				}

				case "status": {
					const entries = await listEntries(me.bus);
					const targets = params.target
						? [mustResolve(entries, params.target).entry]
						: entries.filter(entry => entry.name !== me.name);
					const rows = [];
					for (const entry of targets) {
						const inbox = await messageCount(me.bus, entry.name);
						let sessionBytes: number | null = null;
						let lastLine: string | null = null;
						if (entry.sessionFile) {
							try {
								sessionBytes = (await stat(entry.sessionFile)).size;
							} catch {}
							const text = await readSessionText(entry.sessionFile);
							if (text) lastLine = capLine(text, 100);
						}
						const heartbeatAgeMs = Date.now() - entry.heartbeat;
						const warnings: string[] = [];
						const status = agentStatus(entry);
						if (status !== "alive") warnings.push(status);
						if (heartbeatAgeMs > HEARTBEAT_MS * 3) warnings.push(`${Math.round(heartbeatAgeMs / 1000)}s stale`);
						if (inbox > 0) warnings.push(`inbox ${inbox}`);
						rows.push({
							name: entry.name,
							role: entry.role,
							status,
							pid: entry.pid,
							paneId: entry.paneId ?? null,
							heartbeatAgeMs,
							inbox,
							sessionBytes,
							lastLine,
							warnings,
						});
					}
					const lines = rows.map(
						row =>
							`${row.warnings.length ? "\u{F071}" : "\u{F00C}"} ${row.name} [${row.status}] hb ${Math.round(row.heartbeatAgeMs / 1000)}s inbox ${row.inbox}${row.sessionBytes !== null ? ` ${Math.round(row.sessionBytes / 1024)}K` : ""}${row.lastLine ? ` — ${row.lastLine}` : ""}`,
					);
					return render({ leads: rows }, lines.join("\n") || "no leads");
				}

				case "interrupt": {
					const entry = mustResolve(await listEntries(me.bus), need(params.target, "interrupt needs a target"));
					if (entry.name === me.name) throw new Error("refusing to interrupt the calling session");
					if (agentStatus(entry) !== "alive") throw new Error(`agent "${entry.name}" is ${agentStatus(entry)}`);
					await postMessage(me.bus, { from: me.name, to: entry.name, body: `interrupt from ${me.name}`, kind: "interrupt" });
					return render({ target: entry.name, kind: "interrupt" }, `\u{F04D} interrupt → ${entry.name}`);
				}

				case "tail": {
					const entry = mustResolve(await listEntries(me.bus), need(params.target, "tail needs a target"));
					const lines = Math.min(Math.max(params.lines ?? DEFAULT_READ_LINES, 1), 200);
					if (params.source === "pane") {
						if (!entry.paneId) throw new Error(`no pane id for "${entry.name}"`);
						if (!entry.paneKind) throw new Error(`no terminal recorded for "${entry.name}"; restart it once`);
						const text = await paneText(entry.paneId, entry.paneKind, lines);
						return render({ target: entry.name, source: "pane", lines }, `\u{F0CA} ${entry.name} (pane)\n${text}`);
					}
					if (!entry.sessionFile) throw new Error(`no session file for "${entry.name}"`);
					const text = await readSessionTail(entry.sessionFile, lines);
					if (!text) return render({ target: entry.name, source: "session", lines, text: "" }, `\u{F016} no messages in ${entry.sessionFile}`);
					return render({ target: entry.name, source: "session", lines, text }, `\u{F0CA} ${entry.name} (session)\n${text}`);
				}

				case "pause":
				case "unpause": {
					const entry = mustResolve(await listEntries(me.bus), need(params.target, `${params.action} needs a target`));
					if (entry.name === me.name) throw new Error(`refusing to ${params.action} the calling session`);
					if (params.action === "pause") await setPaused(me.bus, entry.name, me.name);
					else await clearPaused(me.bus, entry.name);
					const paused = params.action === "pause";
					return render({ target: entry.name, paused }, `\u{F04C} ${paused ? "paused" : "resumed"} ${entry.name}`);
				}

				default:
					throw new Error(`unknown action "${params.action}"`);
			}
		},
	});
}
