import { describe, expect, test } from "bun:test";
import { capLine, lastAssistantLine, lastAssistantText, sessionTail, tailLines } from "./session";

function line(value: unknown): string {
	return JSON.stringify(value);
}

const sessionJsonl = [
	line({ type: "header", version: 1 }),
	line({ type: "message", message: { role: "user", content: [{ type: "text", text: "do it" }] } }),
	line({ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] } }),
	line({
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "second" },
				{ type: "text", text: "first line\nsecond line" },
				{ type: "toolCall", name: "bash", input: {} },
			],
		},
	}),
	"{not json",
	line({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "noise" }] } }),
	"",
].join("\n");

describe("lastAssistantText", () => {
	test("walks the JSONL backwards to the newest assistant text", () => {
		expect(lastAssistantText(sessionJsonl)).toBe("first line\nsecond line");
	});

	test("appended text wins", () => {
		const extended = `${sessionJsonl}\n${line({
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "TERMOK" }] },
		})}\n`;
		expect(lastAssistantText(extended)).toBe("TERMOK");
	});

	test("no assistant text means undefined", () => {
		expect(lastAssistantText("")).toBeUndefined();
		expect(
			lastAssistantText(line({ type: "message", message: { role: "assistant", content: [{ type: "toolCall" }] } })),
		).toBeUndefined();
		expect(lastAssistantText(line({ type: "summary", summary: "x" }))).toBeUndefined();
	});

	test("a truncated last line is ignored", () => {
		expect(lastAssistantText(sessionJsonl.slice(0, -12))).toBe("first line\nsecond line");
	});
});

describe("live messages", () => {
	test("lastAssistantLine returns the last non-empty text line", () => {
		const messages = [
			{ role: "assistant", content: [{ type: "text", text: "earlier" }] },
			{ role: "assistant", content: [{ type: "text", text: "done\n  shipped TERMOK  \n" }] },
			{ role: "assistant", content: [{ type: "toolCall", name: "bash" }] },
		];
		expect(lastAssistantLine(messages)).toBe("shipped TERMOK");
		expect(lastAssistantLine("nope")).toBeUndefined();
	});
});

describe("sessionTail", () => {
	test("last messages with roles", () => {
		expect(sessionTail(sessionJsonl, 3)).toBe(
			"user: do it\nassistant: first line second line\ntoolResult: noise",
		);
	});
});

describe("text shaping", () => {
	test("capLine flattens, caps and ellipsises", () => {
		expect(capLine("  a\n b  ", 200)).toBe("a b");
		const capped = capLine("x".repeat(300), 200);
		expect(capped.length).toBe(200);
		expect(capped.endsWith("…")).toBe(true);
	});

	test("tailLines keeps the end", () => {
		expect(tailLines("1\n2\n3\n4", 2)).toBe("3\n4");
		expect(tailLines("1\n2", 40)).toBe("1\n2");
		expect(tailLines("1\n2", 0)).toBe("2");
	});
});
