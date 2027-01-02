import { describe, expect, it } from "vitest";
import { buildChannelLog, type ChannelMessage } from "./channelLog";
import {
	formatAnswer,
	formatError,
	formatThinking,
	markReset,
} from "./formatter";

const APP_ID = "900";
const ASKED_AT = Date.UTC(2027, 0, 2, 12, 0, 0);
const DISCORD_EPOCH = 1_420_070_400_000;

/** A snowflake created the given number of minutes before the question. */
function idBefore(minutes: number): string {
	const ms = ASKED_AT - minutes * 60_000 - DISCORD_EPOCH;
	return String(BigInt(ms) << 22n);
}

const INTERACTION_ID = idBefore(0);

function message(
	minutes: number,
	authorId: string,
	content: string,
	extra: Record<string, unknown> = {},
): ChannelMessage {
	return {
		id: idBefore(minutes),
		type: 0,
		content,
		author: { id: authorId, username: `name-${authorId}` },
		...extra,
	} as unknown as ChannelMessage;
}

function botMessage(
	minutes: number,
	content: string,
	extra: Record<string, unknown> = {},
): ChannelMessage {
	return message(minutes, "901", content, { application_id: APP_ID, ...extra });
}

// Discord returns the newest message first.
const build = (messages: ChannelMessage[], windowSeconds = 10_800) =>
	buildChannelLog([...messages].reverse(), {
		applicationId: APP_ID,
		interactionId: INTERACTION_ID,
		windowSeconds,
	});

describe("buildChannelLog", () => {
	it("lists people and the bot oldest first without names or IDs", () => {
		const log = build([
			message(5, "111", "この曲いいね"),
			message(4, "222", "誰が歌ってるの？"),
			botMessage(3, formatAnswer("センターは誰？", "胡晓慧さんです。"), {
				interaction_metadata: { id: idBefore(3), user: { id: "222" } },
			}),
			message(2, "111", "へえ"),
		]);

		expect(log.text).toBe(
			[
				"[5分前] A: この曲いいね",
				"[4分前] B: 誰が歌ってるの？",
				"[3分前] bot（Bへの回答）: > センターは誰？",
				"  胡晓慧さんです。",
				"[2分前] A: へえ",
			].join("\n"),
		);
		expect(log.messageCount).toBe(4);
		expect(log.text).not.toMatch(/name-|111|222/);
	});

	it("identifies the asker from the pending reply to this question", () => {
		const pending = {
			...botMessage(0, "", {
				interaction_metadata: { id: INTERACTION_ID, user: { id: "222" } },
			}),
			id: String(BigInt(INTERACTION_ID) + 1n),
		};
		const people = [message(2, "111", "a"), message(1, "222", "b")];

		expect(build([...people, pending])).toMatchObject({
			asker: "B",
			askerId: "222",
		});
		expect(build([...people, pending]).text).not.toContain("bot");
		expect(build(people)).not.toHaveProperty("asker");
	});

	it("excludes messages outside the window and after the question", () => {
		const log = build([
			message(181, "111", "too old"),
			message(180, "111", "just in time"),
			{ ...message(0, "111", "later"), id: idBefore(-1) },
		]);

		expect(log.text).toBe("[180分前] A: just in time");
		expect(build([message(6, "111", "old")], 300).text).toBe("");
	});

	it("starts at the latest reset, including its question", () => {
		const log = build([
			message(9, "111", "old topic"),
			botMessage(8, formatAnswer(markReset("first"), "one")),
			message(7, "111", "middle topic"),
			botMessage(6, formatAnswer(markReset("second"), "two")),
			message(5, "111", "new topic"),
		]);

		expect(log.text).toBe(
			"[6分前] bot: > 🔄 second\n  two\n[5分前] A: new topic",
		);
	});

	it("keeps a reset whose answer failed, and ignores the mark from people", () => {
		const failed = build([
			message(9, "111", "old topic"),
			botMessage(8, formatError(markReset("question"), "失敗")),
			message(7, "111", "new topic"),
		]);
		expect(failed.text).toBe("[7分前] A: new topic");

		const quoted = build([
			message(9, "111", "old topic"),
			message(8, "111", "> 🔄 quoted"),
		]);
		expect(quoted.text).toContain("old topic");
	});

	it("skips progress, errors and notices", () => {
		const log = build([
			botMessage(5, formatThinking("question", "考え中")),
			botMessage(4, formatError("question", "失敗")),
			message(3, "111", "joined", { type: 7 }),
			message(2, "111", "返信", { type: 19 }),
		]);

		expect(log.text).toBe("[2分前] A: 返信");
		expect(log.messageCount).toBe(1);
	});

	it("replaces mentions, channels, roles and custom emoji", () => {
		const log = build([
			message(2, "111", "<@222> と <@!111> と <@901> <@&5> <#6> <a:kusa:7>"),
			botMessage(1, "ok"),
		]);

		expect(log.text).toContain(
			"[2分前] B: @A と @B と @bot @ロール #チャンネル :kusa:",
		);
	});

	it("keeps shared video titles, attachments and gallery names", () => {
		const log = build([
			message(3, "111", "https://youtu.be/x", {
				embeds: [{ title: "SNH48 公演" }, {}],
			}),
			message(2, "111", "", { attachments: [{ id: "1" }] }),
			botMessage(1, "", {
				components: [
					{
						type: 12,
						items: [
							{ media: { url: "u" }, description: "唐果" },
							{ media: { url: "v" } },
						],
					},
					{ type: 1, components: [] },
				],
			}),
		]);

		expect(log.text).toBe(
			[
				"[3分前] A: https://youtu.be/x [リンク: SNH48 公演]",
				"[2分前] A: [添付ファイル]",
				"[1分前] bot: [写真: 唐果]",
			].join("\n"),
		);
	});

	it("counts people's messages that arrive without content", () => {
		const log = build([
			message(3, "111", ""),
			message(2, "222", ""),
			botMessage(1, formatAnswer("question", "answer")),
		]);

		expect(log.emptyCount).toBe(2);
		expect(log.messageCount).toBe(1);
	});

	it("drops the oldest messages beyond 64 KiB", () => {
		const log = build(
			Array.from({ length: 50 }, (_, index) =>
				message(50 - index, "111", `${index}:${"あ".repeat(1_000)}`),
			),
		);

		expect(new TextEncoder().encode(log.text).byteLength).toBeLessThanOrEqual(
			64 * 1024,
		);
		expect(log.messageCount).toBe(21);
		expect(log.text).toContain("49:");
		expect(log.text).not.toContain("\n[22分前]");
	});

	it("gives more than 26 people distinct labels", () => {
		const log = build(
			Array.from({ length: 27 }, (_, index) =>
				message(30 - index, String(1_000 + index), "hi"),
			),
		);

		expect(log.text).toContain("] Z: hi");
		expect(log.text).toContain("] A2: hi");
	});
});
