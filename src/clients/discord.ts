import {
	externalServiceErrorFromResponse,
	normalizeExternalServiceError,
} from "../utils/errors";
import { logger as defaultLogger, type Logger } from "../utils/logger";

const DISCORD_API_BASE = "https://discord.com/api/v10";
// Messages echo the question and LLM output, so they must never ping anyone.
// Discord applies its defaults to any request that omits this, edits included.
const NO_MENTIONS = { allowed_mentions: { parse: [] } };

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
	async editOriginalMessage(content: string): Promise<void> {
		try {
			const res = await fetch(`${this.endpoint}/messages/@original`, {
				method: "PATCH",
				body: JSON.stringify({ content, ...NO_MENTIONS }),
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
	async postMessage(content: string): Promise<void> {
		await this.post({ content }, "post message");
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

export const createDiscordWebhookClient = (
	applicationId: string,
	token: string,
	log?: Logger,
): DiscordWebhookClient => {
	return new DiscordWebhookClient(applicationId, token, log);
};
