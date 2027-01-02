import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("discord-interactions", () => ({
	verifyKey: vi.fn().mockResolvedValue(true),
	InteractionType: {
		PING: 1,
		APPLICATION_COMMAND: 2,
		MESSAGE_COMPONENT: 3,
		MODAL_SUBMIT: 5,
	},
	InteractionResponseFlags: {
		EPHEMERAL: 64,
	},
	InteractionResponseType: {
		PONG: 1,
		CHANNEL_MESSAGE_WITH_SOURCE: 4,
		DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
		MODAL: 9,
	},
}));

vi.mock("./utils/requestId", () => ({
	generateRequestId: vi.fn().mockReturnValue("req_test_123"),
}));

vi.mock("discord-api-types/v10", () => ({
	ApplicationCommandOptionType: {
		String: 3,
	},
	InteractionType: {
		ApplicationCommand: 2,
	},
	InteractionResponseType: {
		ChannelMessageWithSource: 4,
	},
}));

import type { Bindings, WorkflowParams } from "./contracts";
import { app } from "./index";

const mockWorkflowCreate = vi.fn();

const mockEnv: Bindings = {
	DISCORD_TOKEN: "test-token",
	DISCORD_PUBLIC_KEY: "test-public-key",
	DISCORD_APPLICATION_ID: "test-app-id",
	GEMINI_API_KEY: "test-gemini-key",
	GOOGLE_SERVICE_ACCOUNT: '{"type":"service_account"}',
	sushanshan_bot: {} as KVNamespace,
	ANSWER_QUESTION_WORKFLOW: {
		create: mockWorkflowCreate,
	} as unknown as Workflow<WorkflowParams>,
};

const mockExecutionCtx = {
	waitUntil: () => {},
	passThroughOnException: () => {},
} as unknown as ExecutionContext;

type ErrorResponseBody = {
	data: {
		embeds: Array<{
			description?: string;
		}>;
	};
};

function postRequest(body: unknown) {
	return new Request("http://localhost/", {
		method: "POST",
		headers: {
			"X-Signature-Ed25519": "valid-sig",
			"X-Signature-Timestamp": "1234567890",
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

function guildAskInteraction(question = "What is this?") {
	return {
		type: 2,
		token: "interaction-token",
		guild_id: "guild-123",
		channel_id: "channel-123",
		member: {
			user: {
				id: "user-123",
			},
		},
		data: {
			name: "ask",
			options: [
				{ name: "ignored", type: 3, value: "not the question" },
				{ name: "question", type: 3, value: question },
			],
		},
	};
}

describe("index", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("GET /", () => {
		it("returns hello message", async () => {
			const req = new Request("http://localhost/");
			const res = await app.fetch(req, mockEnv, mockExecutionCtx);

			expect(res.status).toBe(200);
			expect(await res.text()).toBe("Hello Cloudflare Workers!");
		});

		it("reports the serving version for the deploy guard", async () => {
			const res = await app.fetch(
				new Request("http://localhost/"),
				{
					...mockEnv,
					CF_VERSION_METADATA: { id: "version-1", tag: "", timestamp: "" },
				},
				mockExecutionCtx,
			);

			expect(res.headers.get("X-Worker-Version")).toBe("version-1");
		});
	});

	describe("POST / PING", () => {
		it("responds with PONG", async () => {
			const res = await app.fetch(
				postRequest({ type: 1 }),
				mockEnv,
				mockExecutionCtx,
			);

			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ type: 1 });
		});
	});

	describe("POST / APPLICATION_COMMAND", () => {
		it("creates workflow and returns deferred response", async () => {
			mockWorkflowCreate.mockResolvedValue(undefined);

			const res = await app.fetch(
				postRequest(guildAskInteraction()),
				mockEnv,
				mockExecutionCtx,
			);

			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ type: 5 });
			expect(mockWorkflowCreate).toHaveBeenCalledWith({
				params: {
					token: "interaction-token",
					message: "What is this?",
					requestId: "req_test_123",
					conversationKey: expect.stringMatching(/^[0-9a-f]{64}$/),
					includeFacePhotos: false,
					resetConversation: false,
					receivedAt: expect.any(Number),
				},
			});
			expect(
				JSON.stringify(mockWorkflowCreate.mock.calls[0]?.[0]?.params),
			).not.toContain("user-123");
		});

		it("passes the photo option to the workflow", async () => {
			mockWorkflowCreate.mockResolvedValue(undefined);
			const interaction = guildAskInteraction();
			interaction.data.options.push({
				name: "photo",
				type: 5,
				value: true,
			} as never);

			const res = await app.fetch(
				postRequest(interaction),
				mockEnv,
				mockExecutionCtx,
			);

			expect(res.status).toBe(200);
			expect(mockWorkflowCreate).toHaveBeenCalledWith({
				params: expect.objectContaining({
					message: "What is this?",
					includeFacePhotos: true,
				}),
			});
		});

		it("passes the reset option and the channel to the workflow", async () => {
			mockWorkflowCreate.mockResolvedValue(undefined);
			const interaction = {
				...guildAskInteraction(),
				id: "1001",
				channel_id: "2002",
			};
			interaction.data.options.push({
				name: "reset",
				type: 5,
				value: true,
			} as never);

			await app.fetch(postRequest(interaction), mockEnv, mockExecutionCtx);

			expect(mockWorkflowCreate).toHaveBeenCalledWith({
				params: expect.objectContaining({
					resetConversation: true,
					channel: { channelId: "2002", interactionId: "1001" },
				}),
			});
			expect(
				JSON.stringify(mockWorkflowCreate.mock.calls[0]?.[0]?.params),
			).not.toContain("user-123");
		});

		it("returns error response for an invalid command payload", async () => {
			const res = await app.fetch(
				postRequest({
					...guildAskInteraction(),
					data: { name: "other", options: [] },
				}),
				mockEnv,
				mockExecutionCtx,
			);

			expect(res.status).toBe(200);
			const json = (await res.json()) as ErrorResponseBody;
			expect(json.data.embeds[0].description).toBe(
				"Invalid Discord interaction: invalid command",
			);
		});

		it("returns error response when workflow creation fails", async () => {
			mockWorkflowCreate.mockRejectedValue(new Error("workflow error"));

			const res = await app.fetch(
				postRequest(guildAskInteraction("question")),
				mockEnv,
				mockExecutionCtx,
			);

			expect(res.status).toBe(200);
			const json = (await res.json()) as ErrorResponseBody;
			expect(json.data.embeds[0].description).toBe(
				"Failed to start processing",
			);
		});
	});

	describe("POST / answer buttons", () => {
		const press = (action: string) => ({
			type: 3,
			id: "1001",
			token: "button-token",
			guild_id: "guild-123",
			channel_id: "2002",
			member: { user: { id: "user-123" } },
			message: { id: "3003", content: "> 誰？\n唐果さんです。" },
			data: { custom_id: `answer:${action}`, component_type: 2 },
		});
		const send = async (body: unknown) => {
			const res = await app.fetch(postRequest(body), mockEnv, mockExecutionCtx);
			expect(res.status).toBe(200);
			return res.json();
		};

		it("opens a question form without starting a workflow", async () => {
			expect(await send(press("follow"))).toMatchObject({
				type: 9,
				data: {
					custom_id: "answer-question",
					components: [{ type: 18, component: { type: 4 } }],
				},
			});
			expect(mockWorkflowCreate).not.toHaveBeenCalled();
		});

		it.each([
			["photo", "写真を見る"],
			["detail", "もっと詳しく"],
		])("starts one workflow per answer for %s", async (action, label) => {
			mockWorkflowCreate.mockResolvedValue(undefined);

			expect(await send(press(action))).toEqual({ type: 5 });

			expect(mockWorkflowCreate).toHaveBeenCalledExactlyOnceWith({
				id: `${action}-3003`,
				params: {
					token: "button-token",
					message: label,
					requestId: "req_test_123",
					conversationKey: expect.stringMatching(/^[0-9a-f]{64}$/),
					channel: { channelId: "2002", interactionId: "1001" },
					followUp: { action, answer: "> 誰？\n唐果さんです。" },
					receivedAt: expect.any(Number),
				},
			});
			expect(JSON.stringify(mockWorkflowCreate.mock.calls)).not.toContain(
				"user-123",
			);
		});

		it("tells only the person who pressed again that it is accepted", async () => {
			mockWorkflowCreate.mockRejectedValue(
				new Error("Instance exists (instance.already_exists)"),
			);

			expect(await send(press("detail"))).toEqual({
				type: 4,
				data: { content: expect.stringContaining("受け付けて"), flags: 64 },
			});
		});

		it("reports other workflow failures", async () => {
			mockWorkflowCreate.mockRejectedValue(new Error("unavailable"));

			const json = (await send(press("detail"))) as ErrorResponseBody;
			expect(json.data.embeds[0].description).toBe(
				"Failed to start processing",
			);
		});

		it("starts a workflow for every submitted question", async () => {
			mockWorkflowCreate.mockResolvedValue(undefined);
			const submit = {
				...press("follow"),
				type: 5,
				data: {
					custom_id: "answer-question",
					components: [
						{
							type: 18,
							component: {
								type: 4,
								custom_id: "question",
								value: " 出身は？ ",
							},
						},
					],
				},
			};

			expect(await send(submit)).toEqual({ type: 5 });

			const [options] = mockWorkflowCreate.mock.calls[0] ?? [];
			expect(options).not.toHaveProperty("id");
			expect(options.params).toMatchObject({
				message: "出身は？",
				followUp: { action: "follow", answer: "> 誰？\n唐果さんです。" },
			});
		});

		it("rejects an unknown button", async () => {
			const json = (await send(press("other"))) as ErrorResponseBody;
			expect(json.data.embeds[0].description).toBe(
				"Invalid Discord interaction: unknown button",
			);
			expect(mockWorkflowCreate).not.toHaveBeenCalled();
		});
	});

	describe("POST / invalid interaction type", () => {
		it("returns error response for unknown type", async () => {
			const res = await app.fetch(
				postRequest({ type: 999 }),
				mockEnv,
				mockExecutionCtx,
			);

			expect(res.status).toBe(200);
			const json = (await res.json()) as ErrorResponseBody;
			expect(json.data.embeds[0].description).toBe("Invalid interaction type");
		});
	});
});
