import { describe, expect, it } from "vitest";
import {
	createConversationKey,
	getInteractionType,
	parseButtonPress,
	parseDiscordAskCommand,
	parseQuestionModal,
} from "./interaction";

function guildInteraction(question = "  質問です  ") {
	return {
		type: 2,
		token: "interaction-token",
		guild_id: "guild-1",
		channel_id: "channel-1",
		member: {
			user: {
				id: "user-1",
			},
		},
		data: {
			name: "ask",
			options: [
				{ name: "other", type: 3, value: "ignored" },
				{ name: "question", type: 3, value: question },
			],
		},
	};
}

function dmInteraction(question = "DM question") {
	return {
		type: 2,
		token: "dm-token",
		channel_id: "dm-channel",
		user: {
			id: "dm-user",
		},
		data: {
			name: "ask",
			options: [{ name: "question", type: 3, value: question }],
		},
	};
}

describe("Discord interaction parsing", () => {
	it("reads the interaction type only from an object with a numeric type", () => {
		expect(getInteractionType({ type: 1 })).toBe(1);
		expect(getInteractionType({ type: "1" })).toBeUndefined();
		expect(getInteractionType(null)).toBeUndefined();
	});

	it("parses a guild command by option name and hashes its conversation IDs", async () => {
		const parsed = await parseDiscordAskCommand(guildInteraction());

		expect(parsed).toEqual({
			token: "interaction-token",
			question: "質問です",
			includeFacePhotos: false,
			resetConversation: false,
			conversationKey: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(JSON.stringify(parsed)).not.toContain("user-1");
		expect(JSON.stringify(parsed)).not.toContain("channel-1");
		expect(JSON.stringify(parsed)).not.toContain("guild-1");
	});

	it("reads the photo option only when it is an explicit boolean true", async () => {
		const withPhoto = (option: unknown) => {
			const interaction = guildInteraction();
			interaction.data.options.push(option as never);
			return parseDiscordAskCommand(interaction);
		};

		await expect(
			withPhoto({ name: "photo", type: 5, value: true }),
		).resolves.toMatchObject({ includeFacePhotos: true });
		for (const option of [
			{ name: "photo", type: 5, value: false },
			{ name: "photo", type: 3, value: "true" },
			{ name: "photo", type: 5, value: "true" },
			{ name: "other", type: 5, value: true },
		]) {
			await expect(withPhoto(option)).resolves.toMatchObject({
				includeFacePhotos: false,
			});
		}
	});

	it("reads the reset option only when it is an explicit boolean true", async () => {
		for (const [value, expected] of [
			[true, true],
			[false, false],
			["true", false],
		]) {
			const interaction = guildInteraction();
			interaction.data.options.push({
				name: "reset",
				type: 5,
				value,
			} as never);
			await expect(parseDiscordAskCommand(interaction)).resolves.toMatchObject({
				resetConversation: expected,
				includeFacePhotos: false,
			});
		}
	});

	it("locates the channel for server questions without exposing the user", async () => {
		const ids = { id: "1001", channel_id: "2002" };
		const guild = await parseDiscordAskCommand({
			...guildInteraction(),
			...ids,
		});
		expect(guild.channel).toEqual({
			channelId: "2002",
			interactionId: "1001",
		});
		expect(JSON.stringify(guild)).not.toContain("user-1");

		const dm = await parseDiscordAskCommand({ ...dmInteraction(), ...ids });
		expect(dm).not.toHaveProperty("channel");
	});

	it.each([
		["interaction", { id: undefined, channel_id: "2002" }],
		["interaction", { id: "../1", channel_id: "2002" }],
		["channel", { id: "1001", channel_id: "2002/../3" }],
	])("does not locate a channel from an invalid %s ID", async (_name, ids) => {
		const parsed = await parseDiscordAskCommand({
			...guildInteraction(),
			...ids,
		});
		expect(parsed).not.toHaveProperty("channel");
	});

	it("parses a DM command using the top-level user", async () => {
		const parsed = await parseDiscordAskCommand(dmInteraction());

		expect(parsed.token).toBe("dm-token");
		expect(parsed.question).toBe("DM question");
		expect(parsed.conversationKey).toMatch(/^[0-9a-f]{64}$/);
	});

	it.each([
		["command name", { ...guildInteraction(), data: { name: "other" } }],
		["token", { ...guildInteraction(), token: " " }],
		["channel", { ...guildInteraction(), channel_id: undefined }],
		["guild user", { ...guildInteraction(), member: undefined }],
		["DM user", { ...dmInteraction(), user: undefined }],
		[
			"option name",
			{
				...guildInteraction(),
				data: {
					name: "ask",
					options: [{ name: "other", type: 3, value: "question" }],
				},
			},
		],
		[
			"option type",
			{
				...guildInteraction(),
				data: {
					name: "ask",
					options: [{ name: "question", type: 4, value: "question" }],
				},
			},
		],
	])("rejects a missing or invalid %s", async (_label, interaction) => {
		await expect(parseDiscordAskCommand(interaction)).rejects.toThrow(
			"Invalid Discord interaction",
		);
	});

	it("accepts a 6000-character trimmed question", async () => {
		const parsed = await parseDiscordAskCommand(
			guildInteraction("x".repeat(6000)),
		);

		expect(parsed.question).toHaveLength(6000);
	});

	it.each(["   ", "x".repeat(6001)])(
		"rejects an empty or oversized question",
		async (question) => {
			await expect(
				parseDiscordAskCommand(guildInteraction(question)),
			).rejects.toThrow(
				"Invalid Discord interaction: question must be between 1 and 6000 characters",
			);
		},
	);
});

describe("answer button parsing", () => {
	const origin = {
		id: "1001",
		token: "token",
		guild_id: "guild-1",
		channel_id: "2002",
		member: { user: { id: "user-1" } },
		message: { id: "3003", content: "> もっと詳しく（<@777>）\n回答" },
	};
	const button = { ...origin, type: 3, data: { custom_id: "answer:detail" } };
	const modal = (value: unknown, customId = "answer-question") => ({
		...origin,
		type: 5,
		data: {
			custom_id: customId,
			components: [
				{ type: 10 },
				{ type: 18, component: { custom_id: "question", value } },
			],
		},
	});

	it("shares the conversation with /ask and drops the previous asker", async () => {
		const press = await parseButtonPress(button);

		expect(press.followUp).toEqual({
			action: "detail",
			answer: "> もっと詳しく\n回答",
		});
		const ask = await parseDiscordAskCommand({
			...guildInteraction(),
			...{ id: "1001", channel_id: "2002" },
		});
		expect(press.conversationKey).toBe(ask.conversationKey);
		expect(JSON.stringify(press)).not.toMatch(/user-1|777/);
	});

	it("works in DMs and without readable message content", async () => {
		const press = await parseButtonPress({
			...button,
			guild_id: undefined,
			member: undefined,
			user: { id: "dm-user" },
			message: { id: "3003" },
		});

		expect(press).not.toHaveProperty("channel");
		expect(press.followUp.answer).toBe("");
	});

	it.each([undefined, { id: "x/1" }, { content: "text" }])(
		"rejects a button without a valid message",
		async (message) => {
			await expect(parseButtonPress({ ...button, message })).rejects.toThrow(
				"missing or invalid message",
			);
		},
	);

	it.each([
		["an empty question", modal("  "), "question must be between"],
		["a missing question", modal(undefined), "question must be between"],
		["an oversized question", modal("x".repeat(6001)), "must be between"],
		["another modal", modal("question", "other"), "unknown modal"],
		["no data", { ...origin, type: 5 }, "unknown modal"],
	])("rejects %s", async (_name, value, message) => {
		await expect(parseQuestionModal(value)).rejects.toThrow(message);
	});
});

describe("conversation keys", () => {
	it("is stable for the same guild, channel, and user", async () => {
		const input = {
			guildId: "guild-1",
			channelId: "channel-1",
			userId: "user-1",
		};

		expect(await createConversationKey(input)).toBe(
			await createConversationKey(input),
		);
	});

	it("is shared by everyone in a server channel but not across channels", async () => {
		const baseline = await createConversationKey({
			guildId: "guild-1",
			channelId: "channel-1",
			userId: "user-1",
		});
		const otherUser = await createConversationKey({
			guildId: "guild-1",
			channelId: "channel-1",
			userId: "user-2",
		});
		const otherChannel = await createConversationKey({
			guildId: "guild-1",
			channelId: "channel-2",
			userId: "user-1",
		});

		const otherGuild = await createConversationKey({
			guildId: "guild-2",
			channelId: "channel-1",
			userId: "user-1",
		});

		expect(otherUser).toBe(baseline);
		expect(otherChannel).not.toBe(baseline);
		expect(otherGuild).not.toBe(baseline);
	});

	it("separates DMs by user and channel", async () => {
		const key = (channelId: string, userId: string) =>
			createConversationKey({ channelId, userId });
		const baseline = await key("channel-1", "user-1");

		expect(await key("channel-1", "user-2")).not.toBe(baseline);
		expect(await key("channel-2", "user-1")).not.toBe(baseline);
	});

	it("uses a distinct namespace for DM conversations", async () => {
		const dm = await createConversationKey({
			channelId: "channel-1",
			userId: "user-1",
		});
		const guild = await createConversationKey({
			guildId: "guild-1",
			channelId: "channel-1",
			userId: "user-1",
		});

		expect(dm).not.toBe(guild);
		expect(dm).toMatch(/^[0-9a-f]{64}$/);
	});
});
