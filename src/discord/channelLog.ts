import type { APIMessage } from "discord-api-types/v10";
import { isResetAnswer, isUnfinishedAnswer } from "./formatter";

const DISCORD_EPOCH_MS = 1_420_070_400_000n;
const MAX_LOG_BYTES = 64 * 1024;
// Default, chat input command, reply and context menu command messages. Others
// are notices such as joins and pins.
const CONVERSATION_MESSAGE_TYPES = new Set([0, 19, 20, 23]);
const MEDIA_GALLERY_TYPE = 12;

/** The fields read from a Discord message. */
export type ChannelMessage = Pick<
	APIMessage,
	"id" | "type" | "content" | "author"
> &
	Partial<
		Pick<
			APIMessage,
			| "application_id"
			| "webhook_id"
			| "embeds"
			| "attachments"
			| "components"
			| "interaction_metadata"
		>
	>;

export interface ChannelLog {
	/** Oldest first. Empty when nothing relevant was said. */
	text: string;
	/** Label of the person asking the current question, when known. */
	asker?: string;
	/** For display in Discord only. Never log, store, or send it elsewhere. */
	askerId?: string;
	messageCount: number;
	/**
	 * Messages by people that arrived without any content. All of them being
	 * empty means that the Message Content Intent is off.
	 */
	emptyCount: number;
}

function snowflakeMs(id: string): number {
	return Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS);
}

/** A, B, ... Z, A2, B2, ... */
function letterLabel(index: number): string {
	const letter = String.fromCharCode(65 + (index % 26));
	const round = Math.floor(index / 26) + 1;
	return round === 1 ? letter : `${letter}${round}`;
}

function galleryNames(message: ChannelMessage): string[] {
	return (message.components ?? []).flatMap((component) =>
		component.type === MEDIA_GALLERY_TYPE
			? component.items.flatMap(({ description }) =>
					description ? [description] : [],
				)
			: [],
	);
}

/**
 * Turn raw channel messages into a transcript for the LLM. Real names and IDs
 * are replaced with labels, because server nicknames are easily confused with
 * the people in the knowledge base.
 */
export function buildChannelLog(
	messages: readonly ChannelMessage[],
	{
		applicationId,
		interactionId,
		windowSeconds,
	}: { applicationId: string; interactionId: string; windowSeconds: number },
): ChannelLog {
	const isOwn = (message: ChannelMessage) =>
		message.application_id === applicationId ||
		message.webhook_id === applicationId ||
		message.author.id === applicationId;
	const botIds = new Set([
		applicationId,
		...messages.filter(isOwn).map(({ author }) => author.id),
	]);
	const labels = new Map<string, string>();
	const labelOf = (userId: string): string => {
		if (botIds.has(userId)) return "bot";
		const label = labels.get(userId) ?? letterLabel(labels.size);
		labels.set(userId, label);
		return label;
	};
	const clean = (content: string) =>
		content
			.replace(/<@!?(\d+)>/g, (_match, id: string) => `@${labelOf(id)}`)
			.replace(/<@&\d+>/g, "@ロール")
			.replace(/<#\d+>/g, "#チャンネル")
			.replace(/<a?(:\w+:)\d+>/g, "$1")
			.trim();

	const askedAt = snowflakeMs(interactionId);
	const past = messages
		.filter(
			({ id }) =>
				BigInt(id) < BigInt(interactionId) &&
				askedAt - snowflakeMs(id) <= windowSeconds * 1000,
		)
		.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
	const resetIndex = past.findLastIndex(
		(message) => isOwn(message) && isResetAnswer(message.content),
	);

	let emptyCount = 0;
	const lines: string[] = [];
	for (const message of past.slice(Math.max(0, resetIndex))) {
		if (!CONVERSATION_MESSAGE_TYPES.has(message.type)) continue;
		const own = isOwn(message);
		if (own && isUnfinishedAnswer(message.content)) continue;

		const names = own ? galleryNames(message) : [];
		// Link previews carry the title of a shared video.
		const titles = own
			? []
			: (message.embeds ?? []).flatMap(({ title }) => (title ? [title] : []));
		const parts = [
			clean(message.content),
			...titles.map((title) => `[リンク: ${title}]`),
			...(message.attachments?.length ? ["[添付ファイル]"] : []),
			...(names.length > 0 ? [`[写真: ${names.join("、")}]`] : []),
		].filter(Boolean);
		if (parts.length === 0) {
			if (!own) emptyCount++;
			continue;
		}

		const askedBy = message.interaction_metadata?.user.id;
		const speaker = own
			? askedBy
				? `bot（${labelOf(askedBy)}への回答）`
				: "bot"
			: labelOf(message.author.id);
		const minutes = Math.floor((askedAt - snowflakeMs(message.id)) / 60_000);
		lines.push(
			`[${minutes}分前] ${speaker}: ${parts.join(" ").replaceAll("\n", "\n  ")}`,
		);
	}

	const encoder = new TextEncoder();
	let bytes = 0;
	let start = lines.length;
	while (start > 0) {
		bytes += encoder.encode(`${lines[start - 1]}\n`).byteLength;
		if (bytes > MAX_LOG_BYTES) break;
		start--;
	}
	const kept = lines.slice(start);

	// The pending reply to this question is the only record of who asked it.
	const askerId = messages.find(
		({ interaction_metadata }) => interaction_metadata?.id === interactionId,
	)?.interaction_metadata?.user.id;

	return {
		text: kept.join("\n"),
		...(askerId ? { asker: labelOf(askerId), askerId } : {}),
		messageCount: kept.length,
		emptyCount,
	};
}
