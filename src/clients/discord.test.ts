import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExternalServiceError } from "../utils/errors";
import {
	createDiscordWebhookClient,
	DiscordWebhookClient,
	fetchChannelMessages,
	overwriteCommands,
} from "./discord";

describe("DiscordWebhookClient", () => {
	const originalFetch = globalThis.fetch;

	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	describe("editOriginalMessage", () => {
		it("sends PATCH to correct endpoint", async () => {
			const mockFetch = vi.fn().mockResolvedValue(new Response(null));
			globalThis.fetch = mockFetch;

			const client = new DiscordWebhookClient("app-id", "test-token");
			const result = await client.editOriginalMessage("hello");

			expect(result).toBeUndefined();
			expect(mockFetch).toHaveBeenCalledWith(
				"https://discord.com/api/v10/webhooks/app-id/test-token/messages/@original",
				{
					method: "PATCH",
					body: JSON.stringify({
						content: "hello",
						allowed_mentions: { parse: [] },
					}),
					headers: { "Content-Type": "application/json" },
				},
			);
		});

		it("sends buttons with both edits and new messages", async () => {
			const mockFetch = vi
				.fn()
				.mockImplementation(async () => new Response(null));
			globalThis.fetch = mockFetch;
			const buttons = [{ type: 1, components: [] }];

			const client = new DiscordWebhookClient("app-id", "token");
			await client.editOriginalMessage("edited", buttons);
			await client.postMessage("posted", buttons);

			expect(
				mockFetch.mock.calls.map(([, init]) => JSON.parse(init.body)),
			).toEqual([
				{
					content: "edited",
					components: buttons,
					allowed_mentions: { parse: [] },
				},
				{
					content: "posted",
					components: buttons,
					allowed_mentions: { parse: [] },
				},
			]);
		});

		it("throws a typed error on non-ok response", async () => {
			globalThis.fetch = vi
				.fn()
				.mockResolvedValue(new Response("secret body", { status: 500 }));

			const client = new DiscordWebhookClient("app-id", "token");
			const error = await client
				.editOriginalMessage("content")
				.catch((caught) => caught);

			expect(error).toBeInstanceOf(ExternalServiceError);
			expect(error).toMatchObject({
				service: "discord",
				operation: "edit original message",
				status: 500,
				retryable: true,
			});
			expect(error.message).not.toContain("secret body");
		});

		it("carries Retry-After on a 429 without sleeping in the client", async () => {
			globalThis.fetch = vi.fn().mockResolvedValue(
				new Response(null, {
					status: 429,
					headers: { "Retry-After": "0.1" },
				}),
			);

			const client = new DiscordWebhookClient("app-id", "token");
			const error = await client
				.editOriginalMessage("content")
				.catch((caught) => caught);

			expect(error).toMatchObject({
				status: 429,
				retryable: true,
				retryAfterMs: 100,
			});
		});

		it("normalizes network errors without exposing their message", async () => {
			globalThis.fetch = vi
				.fn()
				.mockRejectedValue(new Error("Network error with test-token"));

			const client = new DiscordWebhookClient("app-id", "token");
			const error = await client
				.editOriginalMessage("content")
				.catch((caught) => caught);

			expect(error).toMatchObject({
				service: "discord",
				status: undefined,
				retryable: true,
			});
			expect(error.message).not.toContain("test-token");
		});
	});

	describe("postMessage", () => {
		it("sends POST to correct endpoint", async () => {
			const mockFetch = vi.fn().mockResolvedValue(new Response(null));
			globalThis.fetch = mockFetch;

			const client = new DiscordWebhookClient("app-id", "test-token");
			const result = await client.postMessage("hello world");

			expect(result).toBeUndefined();
			expect(mockFetch).toHaveBeenCalledWith(
				"https://discord.com/api/v10/webhooks/app-id/test-token",
				{
					method: "POST",
					body: JSON.stringify({
						content: "hello world",
						allowed_mentions: { parse: [] },
					}),
					headers: { "Content-Type": "application/json" },
				},
			);
		});

		it.each([
			[400, false],
			[401, false],
			[403, false],
			[404, false],
			[408, true],
			[429, true],
			[500, true],
			[503, true],
		])("classifies status %s with retryable=%s", async (status, retryable) => {
			globalThis.fetch = vi
				.fn()
				.mockResolvedValue(new Response(null, { status }));

			const client = new DiscordWebhookClient("app-id", "token");
			const error = await client
				.postMessage("content")
				.catch((caught) => caught);

			expect(error).toMatchObject({
				service: "discord",
				operation: "post message",
				status,
				retryable,
			});
		});

		it("normalizes a fetch error", async () => {
			globalThis.fetch = vi.fn().mockRejectedValue(new Error("Network error"));

			const client = new DiscordWebhookClient("app-id", "token");
			const error = await client
				.postMessage("content")
				.catch((caught) => caught);

			expect(error).toBeInstanceOf(ExternalServiceError);
			expect(error).toMatchObject({
				service: "discord",
				operation: "post message",
				retryable: true,
			});
		});
	});

	describe("postComponentsMessage", () => {
		const message = {
			flags: 1 << 15,
			components: [
				{ type: 12, items: [{ media: { url: "https://x/a.jpg" } }] },
			],
		};

		it("sends the components payload as a POST", async () => {
			const mockFetch = vi.fn().mockResolvedValue(new Response(null));
			globalThis.fetch = mockFetch;

			const client = new DiscordWebhookClient("app-id", "test-token");
			await client.postComponentsMessage(message);

			expect(mockFetch).toHaveBeenCalledWith(
				"https://discord.com/api/v10/webhooks/app-id/test-token",
				{
					method: "POST",
					body: JSON.stringify({
						...message,
						allowed_mentions: { parse: [] },
					}),
					headers: { "Content-Type": "application/json" },
				},
			);
		});

		it("throws a typed error on non-ok response", async () => {
			globalThis.fetch = vi
				.fn()
				.mockResolvedValue(new Response(null, { status: 400 }));

			const client = new DiscordWebhookClient("app-id", "token");
			const error = await client
				.postComponentsMessage(message)
				.catch((caught) => caught);

			expect(error).toBeInstanceOf(ExternalServiceError);
			expect(error).toMatchObject({
				service: "discord",
				operation: "post components message",
				status: 400,
				retryable: false,
			});
		});
	});

	describe("fetchChannelMessages", () => {
		it("reads the latest 100 messages with the bot token", async () => {
			const messages = [{ id: "1", content: "hello" }];
			const mockFetch = vi.fn().mockResolvedValue(Response.json(messages));
			globalThis.fetch = mockFetch;

			expect(await fetchChannelMessages("bot-token", "2002")).toEqual(messages);
			expect(mockFetch).toHaveBeenCalledExactlyOnceWith(
				"https://discord.com/api/v10/channels/2002/messages?limit=100",
				{
					headers: {
						Authorization: "Bot bot-token",
						"User-Agent": expect.stringMatching(/^DiscordBot \(/),
					},
					signal: expect.any(AbortSignal),
				},
			);
		});

		it.each([
			[
				"a rejected request",
				() => new Response("secret", { status: 403 }),
				403,
			],
			["an invalid body", () => new Response("secret body"), undefined],
		])("throws a typed error on %s", async (_name, respond, status) => {
			globalThis.fetch = vi.fn().mockResolvedValue(respond());

			const error = await fetchChannelMessages("bot-token", "2002").catch(
				(caught) => caught,
			);

			expect(error).toBeInstanceOf(ExternalServiceError);
			expect(error).toMatchObject({
				service: "discord",
				operation: "read channel messages",
				status,
			});
			expect(error.message).not.toMatch(/secret|bot-token/);
		});
	});

	describe("overwriteCommands", () => {
		it("replaces the global commands with the bot token", async () => {
			const mockFetch = vi.fn().mockResolvedValue(Response.json([]));
			globalThis.fetch = mockFetch;

			await overwriteCommands("bot-token", "app-id", [{ name: "ask" }]);

			expect(mockFetch).toHaveBeenCalledExactlyOnceWith(
				"https://discord.com/api/v10/applications/app-id/commands",
				expect.objectContaining({
					method: "PUT",
					body: '[{"name":"ask"}]',
					headers: expect.objectContaining({ Authorization: "Bot bot-token" }),
				}),
			);
		});

		it("throws a typed error without the response body", async () => {
			globalThis.fetch = vi
				.fn()
				.mockResolvedValue(new Response("secret", { status: 400 }));

			const error = await overwriteCommands("bot-token", "app-id", []).catch(
				(caught) => caught,
			);

			expect(error).toMatchObject({
				service: "discord",
				operation: "register commands",
				status: 400,
			});
			expect(error.message).not.toMatch(/secret|bot-token/);
		});
	});

	describe("createDiscordWebhookClient", () => {
		it("creates a new DiscordWebhookClient instance", () => {
			const client = createDiscordWebhookClient("app-id", "token");
			expect(client).toBeInstanceOf(DiscordWebhookClient);
		});
	});
});
