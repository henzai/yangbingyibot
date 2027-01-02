import type {
	AnswerAction,
	ChannelSource,
	ParsedButtonPress,
	ParsedDiscordAskCommand,
} from "../contracts";
import {
	ACTION_LABELS,
	parseButtonId,
	QUESTION_INPUT_ID,
	QUESTION_MODAL_ID,
} from "./buttons";
import { ASKER_MENTION } from "./formatter";

const APPLICATION_COMMAND_INTERACTION_TYPE = 2;
const STRING_COMMAND_OPTION_TYPE = 3;
const BOOLEAN_COMMAND_OPTION_TYPE = 5;
const ASK_COMMAND_NAME = "ask";
const QUESTION_OPTION_NAME = "question";
const PHOTO_OPTION_NAME = "photo";
const RESET_OPTION_NAME = "reset";
const MAX_QUESTION_LENGTH = 6000;
const DM_GUILD_NAMESPACE = "dm";
const SNOWFLAKE = /^\d+$/;

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getNonEmptyString(
	record: UnknownRecord,
	key: string,
	errorMessage: string,
): string {
	const value = record[key];
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(errorMessage);
	}
	return value.trim();
}

function getUserId(body: UnknownRecord, guildId: string | undefined): string {
	if (guildId !== undefined) {
		const member = body.member;
		if (!isRecord(member) || !isRecord(member.user)) {
			throw new Error("Invalid Discord interaction: missing or invalid user");
		}
		return getNonEmptyString(
			member.user,
			"id",
			"Invalid Discord interaction: missing or invalid user",
		);
	}

	const user = body.user;
	if (!isRecord(user)) {
		throw new Error("Invalid Discord interaction: missing or invalid user");
	}
	return getNonEmptyString(
		user,
		"id",
		"Invalid Discord interaction: missing or invalid user",
	);
}

function bytesToHex(bytes: ArrayBuffer): string {
	return Array.from(new Uint8Array(bytes), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

export function getInteractionType(value: unknown): number | undefined {
	if (!isRecord(value) || typeof value.type !== "number") {
		return undefined;
	}
	return value.type;
}

/** Anything other than an explicit boolean true means "off". */
function isOptionEnabled(options: unknown[], name: string): boolean {
	return options.some(
		(option) =>
			isRecord(option) &&
			option.name === name &&
			option.type === BOOLEAN_COMMAND_OPTION_TYPE &&
			option.value === true,
	);
}

function getChannelSource(
	interactionId: unknown,
	channelId: string,
): ChannelSource | undefined {
	return typeof interactionId === "string" &&
		SNOWFLAKE.test(interactionId) &&
		SNOWFLAKE.test(channelId)
		? { channelId, interactionId }
		: undefined;
}

/** Everyone in a server channel shares one conversation. DMs are per user. */
export async function createConversationKey({
	guildId,
	channelId,
	userId,
}: {
	guildId?: string;
	channelId: string;
	userId: string;
}): Promise<string> {
	const material =
		guildId === undefined
			? `${DM_GUILD_NAMESPACE}:${channelId}:${userId}`
			: `${guildId}:${channelId}`;
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(material),
	);
	return bytesToHex(digest);
}

/** Where the interaction came from. Shared by commands, buttons, and modals. */
async function parseOrigin(value: UnknownRecord) {
	const token = getNonEmptyString(
		value,
		"token",
		"Invalid Discord interaction: missing or invalid token",
	);
	const channelId = getNonEmptyString(
		value,
		"channel_id",
		"Invalid Discord interaction: missing or invalid channel",
	);

	const rawGuildId = value.guild_id;
	if (
		rawGuildId !== undefined &&
		(typeof rawGuildId !== "string" || rawGuildId.trim().length === 0)
	) {
		throw new Error("Invalid Discord interaction: invalid guild");
	}
	const guildId =
		typeof rawGuildId === "string" ? rawGuildId.trim() : undefined;
	const userId = getUserId(value, guildId);
	const channel =
		guildId === undefined ? undefined : getChannelSource(value.id, channelId);

	return {
		token,
		conversationKey: await createConversationKey({
			guildId,
			channelId,
			userId,
		}),
		...(channel ? { channel } : {}),
	};
}

export async function parseDiscordAskCommand(
	value: unknown,
): Promise<ParsedDiscordAskCommand> {
	if (!isRecord(value) || value.type !== APPLICATION_COMMAND_INTERACTION_TYPE) {
		throw new Error("Invalid Discord interaction: invalid command type");
	}

	const origin = await parseOrigin(value);

	const data = value.data;
	if (!isRecord(data) || data.name !== ASK_COMMAND_NAME) {
		throw new Error("Invalid Discord interaction: invalid command");
	}
	if (!Array.isArray(data.options)) {
		throw new Error(
			"Invalid Discord interaction: missing or invalid question option",
		);
	}

	const questionOption = data.options.find(
		(option) =>
			isRecord(option) &&
			option.name === QUESTION_OPTION_NAME &&
			option.type === STRING_COMMAND_OPTION_TYPE,
	);
	if (!isRecord(questionOption) || typeof questionOption.value !== "string") {
		throw new Error(
			"Invalid Discord interaction: missing or invalid question option",
		);
	}

	const question = questionOption.value.trim();
	if (question.length === 0 || question.length > MAX_QUESTION_LENGTH) {
		throw new Error(
			`Invalid Discord interaction: question must be between 1 and ${MAX_QUESTION_LENGTH} characters`,
		);
	}

	return {
		...origin,
		question,
		includeFacePhotos: isOptionEnabled(data.options, PHOTO_OPTION_NAME),
		resetConversation: isOptionEnabled(data.options, RESET_OPTION_NAME),
	};
}

export function parseButtonAction(value: unknown): AnswerAction {
	const action =
		isRecord(value) && isRecord(value.data)
			? parseButtonId(value.data.custom_id)
			: undefined;
	if (!action) {
		throw new Error("Invalid Discord interaction: unknown button");
	}
	return action;
}

async function parseFollowUp(
	value: UnknownRecord,
	action: AnswerAction,
	question: string,
): Promise<ParsedButtonPress> {
	const message = value.message;
	if (
		!isRecord(message) ||
		typeof message.id !== "string" ||
		!SNOWFLAKE.test(message.id)
	) {
		throw new Error("Invalid Discord interaction: missing or invalid message");
	}
	const content = typeof message.content === "string" ? message.content : "";
	return {
		...(await parseOrigin(value)),
		messageId: message.id,
		question,
		// Without the name of the person who pressed the previous button.
		followUp: { action, answer: content.replace(ASKER_MENTION, "").trim() },
	};
}

/** Parse a button that starts an answer right away. */
export async function parseButtonPress(
	value: unknown,
): Promise<ParsedButtonPress> {
	const action = parseButtonAction(value);
	return await parseFollowUp(
		value as UnknownRecord,
		action,
		ACTION_LABELS[action],
	);
}

/** Parse the question typed after pressing the follow-up button. */
export async function parseQuestionModal(
	value: unknown,
): Promise<ParsedButtonPress> {
	const data = isRecord(value) ? value.data : undefined;
	if (
		!isRecord(value) ||
		!isRecord(data) ||
		data.custom_id !== QUESTION_MODAL_ID ||
		!Array.isArray(data.components)
	) {
		throw new Error("Invalid Discord interaction: unknown modal");
	}
	const input = data.components
		.map((label) => (isRecord(label) ? label.component : undefined))
		.find(
			(component) =>
				isRecord(component) && component.custom_id === QUESTION_INPUT_ID,
		);
	const question =
		isRecord(input) && typeof input.value === "string"
			? input.value.trim()
			: "";
	if (question.length === 0 || question.length > MAX_QUESTION_LENGTH) {
		throw new Error(
			`Invalid Discord interaction: question must be between 1 and ${MAX_QUESTION_LENGTH} characters`,
		);
	}
	return await parseFollowUp(value, "follow", question);
}
