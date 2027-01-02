import type { DiscordActionRow } from "../discord/buttons";
import type { ChannelMessage } from "../discord/channelLog";
import {
	externalServiceErrorFromResponse,
	normalizeExternalServiceError,
} from "../utils/errors";
import { logger as defaultLogger, type Logger } from "../utils/logger";

const DISCORD_API_BASE = "https://discord.com/api/v10";
// Messages echo the question and LLM output, so they must never ping anyone.
// Discord applies its defaults to any request that omits this, edits included.
const NO_MENTIONS = { allowed_mentions: { parse: [] } };

// The most that Discord returns in one request.
const CHANNEL_MESSAGE_LIMIT = 100;
const CHANNEL_READ_TIMEOUT_MS = 3_000;
const COMMAND_WRITE_TIMEOUT_MS = 10_000;
const USER_AGENT = "DiscordBot (https://workers.cloudflare.com, 1.0)";

export interface DiscordMediaGalleryItem {
	media: { url: string };
	description?: string;
}

export interface DiscordMediaGalleryComponent {
	type: number;
	items: DiscordMediaGalleryItem[];
}

export interface DiscordComponentsMessage {
	flags: number;
	components: DiscordMediaGalleryComponent[];
}

export class DiscordWebhookClient {
	private endpoint: string;
	private log: Logger;

	constructor(applicationId: string, token: string, log?: Logger) {
		this.endpoint = `${DISCORD_API_BASE}/webhooks/${applicationId}/${token}`;
		this.log = log ?? defaultLogger;
	}

	/**
	 * Edit the original deferred response message (PATCH).
	 * Used for streaming updates.
	 */
	async editOriginalMessage(
		content: string,
		components?: DiscordActionRow[],
	): Promise<void> {
		try {
			const res = await fetch(`${this.endpoint}/messages/@original`, {
				method: "PATCH",
				body: JSON.stringify({ content, components, ...NO_MENTIONS }),
				headers: { "Content-Type": "application/json" },
			});

			if (res.ok) {
				return;
			}

			throw externalServiceErrorFromResponse(
				"discord",
				"edit original message",
				res,
				"Discordへの応答送信に失敗しました。",
			);
		} catch (error) {
			throw normalizeExternalServiceError(error, {
				service: "discord",
				operation: "edit original message",
				userMessage: "Discordへの応答送信に失敗しました。",
			});
		}
	}

	/**
	 * Post a new message to the webhook (POST).
	 * Used for sending responses (e.g., error messages).
	 * Throws on failure.
	 */
	async postMessage(
		content: string,
		components?: DiscordActionRow[],
	): Promise<void> {
		await this.post({ content, components }, "post message");
	}

	/**
	 * Post a Components V2 message (POST), such as a Media Gallery.
	 * Throws on failure.
	 */
	async postComponentsMessage(
		message: DiscordComponentsMessage,
	): Promise<void> {
		await this.post(message, "post components message");
	}

	private async post(body: object, operation: string): Promise<void> {
		try {
			const res = await fetch(this.endpoint, {
				method: "POST",
				body: JSON.stringify({ ...body, ...NO_MENTIONS }),
				headers: { "Content-Type": "application/json" },
			});

			if (!res.ok) {
				throw externalServiceErrorFromResponse(
					"discord",
					operation,
					res,
					"Discordへのメッセージ送信に失敗しました。",
				);
			}

			this.log.info("Discord POST succeeded", { statusCode: res.status });
		} catch (error) {
			throw normalizeExternalServiceError(error, {
				service: "discord",
				operation,
				userMessage: "Discordへのメッセージ送信に失敗しました。",
			});
		}
	}
}

/**
 * Read the latest messages of a channel, newest first. Requires the bot to be
 * able to view the channel and read its message history. Single attempt with a
 * short timeout, because the answer waits for it. Throws on failure.
 */
export async function fetchChannelMessages(
	botToken: string,
	channelId: string,
): Promise<ChannelMessage[]> {
	const operation = "read channel messages";
	const userMessage = "チャンネルの会話を読み取れませんでした。";
	try {
		const res = await fetch(
			`${DISCORD_API_BASE}/channels/${channelId}/messages?limit=${CHANNEL_MESSAGE_LIMIT}`,
			{
				headers: {
					Authorization: `Bot ${botToken}`,
					"User-Agent": USER_AGENT,
				},
				signal: AbortSignal.timeout(CHANNEL_READ_TIMEOUT_MS),
			},
		);
		if (!res.ok) {
			throw externalServiceErrorFromResponse(
				"discord",
				operation,
				res,
				userMessage,
			);
		}
		return await res.json<ChannelMessage[]>();
	} catch (error) {
		throw normalizeExternalServiceError(error, {
			service: "discord",
			operation,
			userMessage,
		});
	}
}

/** Replace every global command of the application. Throws on failure. */
export async function overwriteCommands(
	botToken: string,
	applicationId: string,
	commands: readonly object[],
): Promise<void> {
	const operation = "register commands";
	const userMessage = "コマンドを登録できませんでした。";
	try {
		const res = await fetch(
			`${DISCORD_API_BASE}/applications/${applicationId}/commands`,
			{
				method: "PUT",
				body: JSON.stringify(commands),
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bot ${botToken}`,
					"User-Agent": USER_AGENT,
				},
				signal: AbortSignal.timeout(COMMAND_WRITE_TIMEOUT_MS),
			},
		);
		if (!res.ok) {
			throw externalServiceErrorFromResponse(
				"discord",
				operation,
				res,
				userMessage,
			);
		}
	} catch (error) {
		throw normalizeExternalServiceError(error, {
			service: "discord",
			operation,
			userMessage,
		});
	}
}

export const createDiscordWebhookClient = (
	applicationId: string,
	token: string,
	log?: Logger,
): DiscordWebhookClient => {
	return new DiscordWebhookClient(applicationId, token, log);
};
