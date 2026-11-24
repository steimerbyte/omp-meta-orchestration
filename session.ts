// Reading a lead: the session JSONL on disk, never the terminal. Same message
// shape the live `agent_end` event hands over, so one text extractor serves both.

import { readFile } from "node:fs/promises";

function assistantText(message: unknown): string | undefined {
	if (!message || typeof message !== "object") return undefined;
	if (!("role" in message) || message.role !== "assistant") return undefined;
	if (!("content" in message) || !Array.isArray(message.content)) return undefined;
	const parts: string[] = [];
	for (const part of message.content as unknown[]) {
		if (!part || typeof part !== "object") continue;
		if (!("type" in part) || part.type !== "text") continue;
		if (!("text" in part) || typeof part.text !== "string") continue;
		parts.push(part.text);
	}
	return parts.length ? parts.join("\n") : undefined;
}

/** Newest assistant message with text, walking the JSONL backwards. */
export function lastAssistantText(jsonl: string): string | undefined {
	const lines = jsonl.split("\n");
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index]?.trim();
		if (!line?.startsWith("{")) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (!entry || typeof entry !== "object") continue;
		if (!("type" in entry) || entry.type !== "message") continue;
		const text = assistantText("message" in entry ? entry.message : undefined);
		if (text) return text;
	}
	return undefined;
}

/** Last non-empty line of the newest assistant text in live messages. */
export function lastAssistantLine(messages: unknown): string | undefined {
	if (!Array.isArray(messages)) return undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const text = assistantText(messages[index]);
		if (!text) continue;
		const lines = text
			.split("\n")
			.map(line => line.trim())
			.filter(Boolean);
		if (lines.length) return lines[lines.length - 1];
	}
	return undefined;
}

/** Single-line, capped — the bus has no need for multi-line bodies in notifications. */
export function capLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function tailLines(text: string, count: number): string {
	const lines = text.split("\n");
	return lines.slice(Math.max(0, lines.length - Math.max(1, count))).join("\n");
}

export async function readSessionText(sessionFile: string): Promise<string | undefined> {
	let jsonl: string;
	try {
		jsonl = await readFile(sessionFile, "utf8");
	} catch {
		return undefined;
	}
	return lastAssistantText(jsonl);
}

function messageText(message: unknown): string | undefined {
	if (!message || typeof message !== "object" || !("content" in message)) return undefined;
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		if (!("type" in part) || part.type !== "text") continue;
		if (!("text" in part) || typeof part.text !== "string") continue;
		parts.push(part.text);
	}
	return parts.length ? parts.join("\n") : undefined;
}

/** Last `limit` user/assistant messages as role:text lines. */
export function sessionTail(jsonl: string, limit: number): string {
	const lines: string[] = [];
	for (const raw of jsonl.split("\n")) {
		const line = raw.trim();
		if (!line.startsWith("{")) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "message") continue;
		if (!("message" in entry)) continue;
		const message = entry.message;
		if (!message || typeof message !== "object" || !("role" in message)) continue;
		const text = messageText(message);
		if (!text) continue;
		lines.push(`${String(message.role)}: ${capLine(text, 160)}`);
	}
	return lines.slice(-Math.max(1, limit)).join("\n");
}

export async function readSessionTail(sessionFile: string, limit: number): Promise<string | undefined> {
	let jsonl: string;
	try {
		jsonl = await readFile(sessionFile, "utf8");
	} catch {
		return undefined;
	}
	return sessionTail(jsonl, limit);
}
