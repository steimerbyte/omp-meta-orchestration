// Meta-orchestration: a master session spawns visible OMP leads (own terminal,
// own context, own session file) and talks to them over the file bus in bus.ts.
// Subagents never take part; each action is guarded against them.

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
	type AgentEntry,
	type BusMessage,
	HEARTBEAT_MS,
	MASTER_NAME,
	PEER_NAME,
	POLL_MS,
	agentDir,
	agentStatus,
	busDir,
	readJson,
	claimIdName,
	claimName,
	listEntries,
	liveMasters,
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
	orcaSend,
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
	"promote",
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
	lead: "☰", // U+2630, safe in every font (was U+F0C0, a Nerd Font glyph)
	peer: "☏", // U+260F, safe in every font (was U+F007, a Nerd Font glyph)
};

const render = (details: unknown, text: string) => ({ content: [{ type: "text" as const, text }], details });

interface Self {
	name: string;
	role: string;
	bus: string;
	master?: string;
	/** ACP/headless session: the poller cannot start a turn; the next prompt delivers. */
	acp: boolean;
}

export const SUBAGENT_DENIED =
	"meta_orchestration is main-session only; subagents cannot orchestrate leads";

/**
 * Guards are pure so they are testable: subagents never touch the bus, and a
 * non-master may message but not create, close or resume other agents.
 */
export function checkTool(
	action: string,
	agentKind: string,
	options: { role: string; to?: string; target?: string },
): string | undefined {
	if (agentKind !== "main") return SUBAGENT_DENIED;
	if (options.role === "master") return undefined;
	if (["spawn", "resume", "close", "restart", "interrupt", "pause", "unpause"].includes(action)) {
		return `a ${options.role} cannot ${action} other agents`;
	}
	if (action === "send" && options.to === "all") return "only the master can broadcast to all";
	return undefined;
}

/** ACP mode: `omp acp` or `--mode=acp`. Its client owns the turns; an extension cannot start one. */
export function isAcpMode(argv: string[]): boolean {
	// Bun-compiled binaries put an internal script path before the CLI args,
	// so the subcommand is not argv[1]; a bare "acp" argument is the command.
	if (argv.includes("acp")) return true;
	if (argv.some(arg => arg === "--mode=acp")) return true;
	const index = argv.indexOf("--mode");
	return index >= 0 && argv[index + 1] === "acp";
}

/** A folder with a MASTER file makes its OMP session the master — e.g. an Orca bot home. */
export async function hasMasterMarker(cwd: string): Promise<boolean> {
	const info = await stat(join(cwd, "MASTER")).catch(() => undefined);
	return info?.isFile() ?? false;
}

/** A folder with a LEAD file makes its OMP session a project lead — e.g. a bot home. */
export async function hasLeadMarker(cwd: string): Promise<boolean> {
	const info = await stat(join(cwd, "LEAD")).catch(() => undefined);
	return info?.isFile() ?? false;
}

/** The bot name in a bot home's bot.json; undefined outside a bot home or without bot.json. */
export async function botName(cwd: string): Promise<string | undefined> {
	const info = await readJson<{ name?: unknown }>(join(cwd, "bot.json"));
	return typeof info?.name === "string" && info.name ? info.name : undefined;
}

/** One master per bus: a second ADA_ROLE=master becomes a lead instead of splitting the role. */
export function effectiveRole(
	requested: string,
	liveMasters_: AgentEntry[],
	pid: number,
): { role: string; otherMaster?: AgentEntry } {
	const otherMaster = requested === "master" ? liveMasters_.find(entry => entry.pid !== pid) : undefined;
	return { role: otherMaster ? "lead" : requested, otherMaster };
}

/**
 * The declared role of a session: ADA_ROLE wins, then the MASTER/LEAD marker,
 * then the bot name (ADA is the master, any other bot a lead). Anything else
 * is a lead: ADA is the only master, every other main agent is a lead.
 */
export async function declaredRole(
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
	const explicit = env.ADA_ROLE?.trim();
	if (explicit) return explicit;
	if (await hasMasterMarker(cwd)) return "master";
	if (await hasLeadMarker(cwd)) return "lead";
	const name = await botName(cwd);
	if (name === "ADA") return "master";
	return "lead";
}

/**
 * A lead started before the master binds to the one live master once it
 * appears; a bound lead never rebinds. Returns the name to write.
 */
export function bindMaster(
	master: string | undefined,
	entries: AgentEntry[],
	pid: number,
): string | undefined {
	if (master) return master;
	return liveMasters(entries).find(entry => entry.pid !== pid)?.name;
}

/** Only spawned workers are controlled; a master and a peer are not spawn targets. */
export function checkControlTarget(name: string, role: string): string | undefined {
	if (role !== "master" && role !== "peer") return undefined;
	return `"${name}" is a ${role}, not a spawned lead; control it from its own session`;
}

/** "master" means the own master for a lead or peer; for a lead without one it stays literal. */
export function masterRecipient(to: string, ownMaster: string | undefined, entries: AgentEntry[]): string {
	if (to !== "master") return to;
	if (ownMaster) return ownMaster;
	const live = liveMasters(entries);
	if (live.length === 1) return live[0]!.name;
	if (live.length === 0) throw new Error("no live master on this bus; start one with ADA_ROLE=master");
	throw new Error(`"master" is ambiguous: ${live.map(entry => entry.name).join(", ")}`);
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
	if (MASTER_NAME.test(name) || PEER_NAME.test(name)) return `"${name}" is reserved for master and peer ids`;
	if (name === masterName) return "cannot spawn a lead with the master's own name";
	return undefined;
}

/** promote makes the target the one master; only the master or the target session may ask. */
export function checkPromote(target: { name: string; role: string }, me: { name: string; role: string }): string | undefined {
	if (target.role === "master") return `"${target.name}" is already the master`;
	if (me.role === "master" || target.name === me.name) return undefined;
	return "only the master (or the session itself) can promote";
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
		hasUI: boolean;
		sessionManager: { getSessionFile(): string | undefined };
	}): Promise<Self> {
		if (self) return self;
		const bus = busDir();
		const live = await listEntries(bus);
		const seed = ctx.sessionManager.getSessionFile() ?? `pid:${process.pid}`;
		const requested = await declaredRole(ctx.cwd, process.env);
		const explicit = env("ADA_AGENT_NAME");
		const { role, otherMaster } = effectiveRole(requested, liveMasters(live), process.pid);
		if (otherMaster) warn(`master ${otherMaster.name} is running; this session is a lead`);
		const desired =
			role === "master"
				? explicit && explicit !== "master"
					? explicit
					: await claimIdName(bus, "master", seed)
				: role === "peer"
					? explicit ?? (await claimIdName(bus, "peer", seed))
					: explicit ?? `${basename(ctx.cwd)}-lead`;
		const name = claimName(desired, process.pid, await readEntry(bus, desired));
		// A spawn tag wins; a hand-started session detects its own terminal.
		const tagged = env("ADA_PANE_KIND");
		const paneKind = tagged && Object.hasOwn(PANE_ENV, tagged) ? (tagged as PaneKind) : hostPaneKind();
		const paneId = paneKind ? env(PANE_ENV[paneKind]) : undefined;
		const acp = !ctx.hasUI || isAcpMode(process.argv);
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
			acp,
			orcaSession: env("ORCA_AGENT_SESSION_ID"),
			startedAt: Date.now(),
			heartbeat: Date.now(),
		});
		self = { name, role, bus, master: env("ADA_MASTER"), acp };
		if (role === "lead" && !self.master) {
			const master = liveMasters(live).find(entry => entry.pid !== process.pid);
			if (master) {
				const entry = await readEntry(bus, name);
				if (entry) await writeEntry(bus, { ...entry, master: master.name });
				self.master = master.name;
			}
		}
		return self;
	}

	function warn(message: string): void {
		pi.logger.warn(`meta_orchestration: ${message}`);
	}

	async function beat(me: Self): Promise<void> {
		const current = await readEntry(me.bus, me.name);
		if (!current || current.pid !== process.pid) return; // name was taken over
		const master = bindMaster(current.master, await listEntries(me.bus), process.pid);
		if (master && master !== current.master) self!.master = master;
		await writeEntry(me.bus, { ...current, heartbeat: Date.now(), master });
	}

	/** The target re-registers itself as the one master; the old master stays registered. */
	async function promoteSelf(bus: string, name: string): Promise<void> {
		const entry = await readEntry(bus, name);
		if (!entry || entry.pid !== process.pid) throw new Error(`"${name}" is not this process`);
		const seed = entry.sessionFile ?? `pid:${process.pid}`;
		const masterName = await claimIdName(bus, "master", seed);
		await writeEntry(bus, { ...entry, name: masterName, role: "master", master: undefined });
		self = { ...self!, name: masterName, role: "master", master: undefined };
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
				// A promote is a bus message like any other: it re-registers the
				// session as the one master without restarting it.
				if (message.kind === "promote") {
					await removeMessage(me.bus, me.name, message.file);
					await promoteSelf(me.bus, me.name);
					continue;
				}
				// ACP sessions have no turn to start: the message stays in the inbox
				// until the client's next prompt picks it up in before_agent_start.
				if (me.acp) continue;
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
						: `${me.role}: ${me.name}`;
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

	// ACP sessions cannot start a turn; the client's next prompt carries the inbox.
	pi.on("before_agent_start", async () => {
		if (!self?.acp) return;
		const me = self;
		if (await isPaused(me.bus, me.name)) return;
		const messages = await pendingMessages(me.bus, me.name);
		if (messages.length === 0) return;
		// A promote re-registers the session without a turn of its own; the
		// deliverable messages still ride along with this prompt.
		const promotes = messages.filter(message => message.kind === "promote");
		if (promotes.length > 0) {
			for (const message of promotes) await removeMessage(me.bus, me.name, message.file);
			await promoteSelf(me.bus, me.name);
		}
		const deliverable = messages.filter(message => message.kind !== "interrupt" && message.kind !== "promote");
		if (deliverable.length === 0) return;
		const text = deliverable
			.map(message => `\u{F0E0} ${message.from} → ${me.name}: ${message.body}`)
			.join("\n");
		for (const message of deliverable) await removeMessage(me.bus, me.name, message.file);
		return { message: { customType: "meta_orchestration", content: text, display: true } };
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

	const controllable = (entry: AgentEntry): AgentEntry => {
		const denied = checkControlTarget(entry.name, entry.role);
		if (denied) throw new Error(denied);
		return entry;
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
		target: z.string().optional().describe("read/close/restart/status/interrupt/tail/pause/unpause/promote: agent name or unique prefix"),
		lines: z.number().optional().describe("read/tail: trailing lines, default 40"),
		source: z.enum(["session", "pane"]).optional().describe("tail: session JSONL (default) or the visible terminal pane"),
	});

	// The schema type must be passed explicitly: registerTool loses it to `unknown`
	// when it infers TParams from a zod-shim object literal.
	pi.registerTool<typeof parameters>({
		name: "meta_orchestration",
		label: "Meta-Orchestration",
		description:
			"Meta-orchestration: one master session (ADA) spawns visible OMP leads and steers them over a file-based IRC bus. ADA is detected by its bot name or a MASTER marker; every other main session is a lead (ADA_ROLE, LEAD marker, any other bot name, or a plain session) that can list, send, read, status and tail but not spawn or close. Actions: list, spawn, send, wait, read, close, restart, resume, status, interrupt, tail, pause, unpause, promote. Leads have their own context, session file and terminal. This is not for task subagents. The master has a six-digit id (master-######, shown as #######); a lead may only address its own master.",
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
			if (ctx.agent.kind !== "main") throw new Error(SUBAGENT_DENIED);
			const me = await ensureSelf(ctx);
			const denied = checkTool(params.action, ctx.agent.kind, { role: me.role, to: params.to, target: params.target });
			if (denied) throw new Error(denied);

			switch (params.action) {
				case "promote": {
					const entries = await listEntries(me.bus);
					const entry = mustResolve(entries, need(params.target, "promote needs a target"));
					const denied = checkPromote(entry, { name: me.name, role: me.role });
					if (denied) throw new Error(denied);
					if (entry.name === me.name) {
						await promoteSelf(me.bus, me.name);
						return render({ promoted: entry.name }, `♛ promoted ${me.name} to master`);
					}
					if (agentStatus(entry) !== "alive") throw new Error(`agent "${entry.name}" is ${agentStatus(entry)}`);
					await postMessage(me.bus, { from: me.name, to: entry.name, body: "promote", kind: "promote" });
					return render({ promoted: entry.name }, `♛ ${me.name} → ${entry.name}: promote queued`);
				}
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
					const role = params.role ?? "lead";
					if (role === "master") throw new Error("masters are started by hand with ADA_ROLE=master, not spawned");
					const cwd = await requireDir(need(params.cwd, "spawn needs cwd"));
					const existing = await readEntry(me.bus, name);
					if (existing && agentStatus(existing) === "alive") {
						throw new Error(`agent "${name}" is already running (pid ${existing.pid}); close it first`);
					}
					const outcome = await spawnLead({
						name,
						cwd,
						master: me.name,
						role,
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
							entry =>
								entry.name !== me.name &&
								entry.role !== "master" &&
								agentStatus(entry) === "alive",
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
					const recipient = masterRecipient(to, me.master, entries);
					const entry = mustResolve(entries, recipient);
					if (me.master) {
						const foreign = checkLeadMessage(entry, me.master);
						if (foreign) throw new Error(foreign);
					}
					const status = agentStatus(entry);
					if (status !== "alive") {
						throw new Error(
							`agent "${entry.name}" is ${status}; resume it with meta_orchestration({action:"resume", name:"${entry.name}"})`,
						);
					}
					// An ACP chat cannot start a turn, but Orca can prompt it by chat id.
					if (entry.acp) {
						if (!entry.orcaSession) {
							throw new Error(
								`"${entry.name}" is an ACP session without an Orca id; it cannot be woken from the bus`,
							);
						}
						const sent = await orcaSend(entry.orcaSession, `\u{F0E0} ${me.name} → ${entry.name}: ${body}`);
						if (!sent.ok) throw new Error(`"${entry.name}" could not be woken: ${sent.error}`);
						return render(
							{ from: me.name, to: entry.name, orcaSession: entry.orcaSession, requestId: sent.requestId ?? null },
							`\u{F1D8} ${me.name} → ${entry.name} via orca${sent.requestId ? ` (${sent.requestId})` : ""}`,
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
					const entry = controllable(
						mustResolve(await listEntries(me.bus), need(params.target, "close needs a target")),
					);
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
					const entry = controllable(
						mustResolve(await listEntries(me.bus), need(params.target, "restart needs a target")),
					);
					if (entry.name === me.name) throw new Error("refusing to restart the calling session");
					const cwd = await requireDir(params.cwd ?? entry.cwd);
					const request = {
						name: entry.name,
						cwd,
						master: me.name,
						role: entry.role,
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
					const entry = controllable(mustResolve(await listEntries(me.bus), name));
					if (agentStatus(entry) === "alive") throw new Error(`agent "${entry.name}" is still running (pid ${entry.pid})`);
					if (!entry.sessionFile) throw new Error(`no session file recorded for "${entry.name}"`);
					const cwd = await requireDir(params.cwd ?? entry.cwd);
					const outcome = await spawnLead({
						name: entry.name,
						cwd,
						master: me.name,
						role: entry.role,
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
					const entry = controllable(
						mustResolve(await listEntries(me.bus), need(params.target, "interrupt needs a target")),
					);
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
					const entry = controllable(
						mustResolve(await listEntries(me.bus), need(params.target, `${params.action} needs a target`)),
					);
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
