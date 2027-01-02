import {
	InteractionResponseFlags,
	InteractionResponseType,
	InteractionType,
} from "discord-interactions";
import { Hono } from "hono";
import { loadConfig } from "./config";
import type { Bindings, WorkflowParams } from "./contracts";
import { buildQuestionModal } from "./discord/buttons";
import { syncCommands } from "./discord/commandSync";
import {
	getInteractionType,
	parseButtonAction,
	parseButtonPress,
	parseDiscordAskCommand,
	parseQuestionModal,
} from "./discord/interaction";
import { runHealthCheck } from "./health";
import { verifyDiscordInteraction } from "./middleware/verifyDiscordInteraction";
import { errorResponse } from "./responses/errorResponse";
import { type Logger, logger } from "./utils/logger";
import { generateRequestId } from "./utils/requestId";

// Re-export the Workflow class for Cloudflare to discover
export { AnswerQuestionWorkflow } from "./workflows/answerQuestionWorkflow";

const DEFERRED_ANSWER = {
	type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
};
const ALREADY_PRESSED = {
	type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
	data: {
		content:
			"このボタンはもう受け付けています。回答が出ていないときは「続けて聞く」で聞いてください。",
		flags: InteractionResponseFlags.EPHEMERAL,
	},
};

/** Returns false when a workflow with the given ID already exists. */
async function startWorkflow(
	env: Bindings,
	log: Logger,
	options: { id?: string; params: WorkflowParams & { receivedAt: number } },
): Promise<boolean> {
	try {
		await env.ANSWER_QUESTION_WORKFLOW.create(options);
		log.info("AnswerQuestionWorkflow created", {
			durationMs: Date.now() - options.params.receivedAt,
		});
		return true;
	} catch (error) {
		const message = error instanceof Error ? error.message : "Unknown error";
		if (options.id && message.includes("(instance.already_exists)")) {
			log.info("Button was already pressed");
			return false;
		}
		log.error("Failed to create workflow", { error: message });
		throw new Error("Failed to start processing");
	}
}

const app = new Hono<{ Bindings: Bindings }>();

app.get("/", (c) => {
	// The deploy guard uses this to confirm that the new version is serving.
	const version = c.env.CF_VERSION_METADATA?.id;
	if (version) c.header("X-Worker-Version", version);
	return c.text("Hello Cloudflare Workers!");
});

app.post("/", verifyDiscordInteraction, async (c) => {
	const receivedAt = Date.now();
	const requestId = generateRequestId();
	const log = logger.withContext({ requestId });

	try {
		const body: unknown = await c.req.json();
		switch (getInteractionType(body)) {
			// CRITICAL: Discord Interactions Endpoint Requirement
			// DO NOT REMOVE: Discord sends PING (type=1) requests to verify endpoint availability
			// and requires PONG (type=1) response for successful verification.
			// Removing this will cause Discord to reject the interactions endpoint.
			// Reference: https://discord.com/developers/docs/interactions/receiving-and-responding#receiving-an-interaction
			case InteractionType.PING:
				return c.json({ type: InteractionResponseType.PONG });
			case InteractionType.APPLICATION_COMMAND: {
				// Fail fast at the request boundary before creating a Workflow.
				loadConfig(c.env);
				const {
					token,
					question,
					includeFacePhotos,
					resetConversation,
					conversationKey,
					channel,
				} = await parseDiscordAskCommand(body);

				log.info("Starting AnswerQuestionWorkflow", {
					messageLength: question.length,
					includeFacePhotos,
					resetConversation,
				});
				await startWorkflow(c.env, log, {
					params: {
						token,
						message: question,
						requestId,
						conversationKey,
						includeFacePhotos,
						resetConversation,
						...(channel ? { channel } : {}),
						receivedAt,
					},
				});
				return c.json(DEFERRED_ANSWER);
			}
			case InteractionType.MESSAGE_COMPONENT:
			case InteractionType.MODAL_SUBMIT: {
				const isButton =
					getInteractionType(body) === InteractionType.MESSAGE_COMPONENT;
				if (isButton && parseButtonAction(body) === "follow") {
					return c.json({
						type: InteractionResponseType.MODAL,
						data: buildQuestionModal(),
					});
				}
				loadConfig(c.env);
				const {
					token,
					messageId,
					question,
					conversationKey,
					channel,
					followUp,
				} = isButton
					? await parseButtonPress(body)
					: await parseQuestionModal(body);

				log.info("Starting AnswerQuestionWorkflow from a button", {
					action: followUp.action,
					messageLength: question.length,
				});
				const started = await startWorkflow(c.env, log, {
					// The same button on the same answer gives the same result, so its
					// instance ID makes repeated presses start only one workflow.
					...(isButton ? { id: `${followUp.action}-${messageId}` } : {}),
					params: {
						token,
						message: question,
						requestId,
						conversationKey,
						...(channel ? { channel } : {}),
						followUp,
						receivedAt,
					},
				});
				return c.json(started ? DEFERRED_ANSWER : ALREADY_PRESSED);
			}
			default:
				throw new Error("Invalid interaction type");
		}
	} catch (e) {
		// This catch only handles synchronous errors before deferred response
		log.error("Request failed", {
			error: e instanceof Error ? e.message : "Unknown error",
		});
		return c.json(
			errorResponse(e instanceof Error ? e.message : "Unknown error"),
		);
	}
});

export { app };

export default {
	fetch: app.fetch,
	scheduled: async (
		_event: ScheduledEvent,
		env: Bindings,
		ctx: ExecutionContext,
	) => {
		const log = logger.withContext({ trigger: "scheduled" });
		log.info("Cron health check started");
		ctx.waitUntil(runHealthCheck(env, log));
		ctx.waitUntil(syncCommands(env, log));
	},
};
