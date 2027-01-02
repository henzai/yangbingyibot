import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import {
	createDiscordWebhookClient,
	fetchChannelMessages,
} from "../clients/discord";
import { createGitHubIssueClient, type ErrorReport } from "../clients/github";
import {
	createMetricsClient,
	type IMetricsClient,
	NoOpMetricsClient,
	type RequestLatencyMetricData,
} from "../clients/metrics";
import { getSheetData } from "../clients/spreadSheet";
import { type AppConfig, loadConfig } from "../config";
import type {
	Bindings,
	ChannelSource,
	FollowUp,
	HistoryEntry,
} from "../contracts";
import { buildAnswerButtons } from "../discord/buttons";
import { buildChannelLog, type ChannelLog } from "../discord/channelLog";
import { createDiscordDeliveryService } from "../discord/delivery";
import {
	formatAnswer,
	formatError,
	formatThinking,
	markReset,
	normalizeDiscordText,
	withAsker,
} from "../discord/formatter";
import {
	extractImages,
	replaceImagesWithNames,
	suppressLinkEmbeds,
} from "../discord/images";
import { createLlmGateway } from "../llm/factory";
import {
	buildAnswerPrompt,
	buildFollowUpMessage,
	buildQuestionMessage,
} from "../llm/promptBuilder";
import { StreamCoordinator } from "../llm/streamCoordinator";
import {
	createThinkingSummarizer,
	THINKING_FALLBACK,
} from "../llm/thinkingSummarizer";
import type { LlmFinish, LlmUsage } from "../llm/types";
import { addLlmUsage, normalizeSavedUsage, zeroUsage } from "../llm/usage";
import {
	createConversationHistoryRepository,
	normalizeHistory,
} from "../repositories/conversationHistory";
import { createDeduplicationStore } from "../repositories/deduplicationStore";
import { createSheetCacheRepository } from "../repositories/sheetCache";
import {
	ExternalServiceError,
	getErrorMessage,
	getExternalErrorLogContext,
	getUserMessage,
} from "../utils/errors";
import { type Logger, logger } from "../utils/logger";
import type {
	DiscordResponseOutput,
	HistoryOutput,
	SaveHistoryOutput,
	SheetDataOutput,
	StreamingLlmOutput,
	WorkflowParams,
} from "./types";

/**
 * Get MetricsClient from env, falling back to NoOp if binding is unavailable
 */
function getMetricsClient(env: Bindings, log: Logger): IMetricsClient {
	if (env.METRICS) {
		return createMetricsClient(env.METRICS, log);
	}
	return new NoOpMetricsClient();
}

/** Provider-independent empty-answer explanation; keep existing Japanese messages. */
function emptyResponseUserMessage(finish: LlmFinish): string {
	if (finish.reason === "length")
		return "思考が長くなりすぎて回答を生成できませんでした。質問を短く区切って再度お試しください。";
	if (finish.reason === "blocked")
		return "安全性フィルタにより回答できませんでした。";
	return "AIから有効な応答が得られませんでした。";
}

/** Decode completed steps written by the previous deployment on Workflow replay. */
export function normalizeStreamingOutput(
	result: StreamingLlmOutput,
): StreamingLlmOutput {
	return {
		...result,
		updatedHistory: normalizeHistory(result.updatedHistory),
		usage: normalizeSavedUsage(result.usage),
		thinkingSummaryUsage: normalizeSavedUsage(result.thinkingSummaryUsage),
		thinkingSummaryRetryCount:
			typeof result.thinkingSummaryRetryCount === "number"
				? result.thinkingSummaryRetryCount
				: null,
		answerDurationMs:
			typeof result.answerDurationMs === "number"
				? result.answerDurationMs
				: null,
		answerFirstTextDurationMs:
			typeof result.answerFirstTextDurationMs === "number"
				? result.answerFirstTextDurationMs
				: null,
		answerRetryCount:
			typeof result.answerRetryCount === "number"
				? result.answerRetryCount
				: null,
		preAnswerDurationMs: numberOrNull(result.preAnswerDurationMs),
		firstAnswerVisibleAt: numberOrNull(result.firstAnswerVisibleAt),
		finalDeliveredAt: numberOrNull(result.finalDeliveredAt),
	};
}

function numberOrNull(value: unknown): number | null {
	return typeof value === "number" ? value : null;
}

/** Elapsed ms from a start that may be unknown (older payloads/checkpoints). */
function elapsedSince(
	start: number | null | undefined,
	end: number | null | undefined,
): number | null {
	return typeof start === "number" && typeof end === "number"
		? end - start
		: null;
}

type LlmStepMetricState = {
	answerDurationMs: number | null;
	answerFirstTextDurationMs: number | null;
	answerRetryCount: number | null;
	summaryUsage: LlmUsage | null;
	summaryCallCount: number;
	summarySuccessCount: number;
	summaryDurationMs: number;
	summaryRetryCount: number | null;
};

function createLlmStepMetricState(): LlmStepMetricState {
	return {
		answerDurationMs: null,
		answerFirstTextDurationMs: null,
		answerRetryCount: null,
		summaryUsage: null,
		summaryCallCount: 0,
		summarySuccessCount: 0,
		summaryDurationMs: 0,
		summaryRetryCount: null,
	};
}

// Step 1: Get sheet data from KV cache or Google Sheets
export async function getSheetDataStep(
	env: Bindings,
	log: Logger,
): Promise<SheetDataOutput> {
	const config = loadConfig(env);
	const cache = createSheetCacheRepository(env.sushanshan_bot, log);

	const cachedData = await cache.get(config.spreadsheet);
	if (cachedData) {
		log.info("Sheet data loaded from cache");
		return {
			sheetInfo: cachedData.sheetInfo,
			description: cachedData.description,
			fromCache: true,
		};
	}

	log.info("Fetching sheet data from Google Sheets");
	const data = await getSheetData(
		config.googleServiceAccount,
		log,
		config.spreadsheet,
	);

	// Save to cache (best effort)
	try {
		await cache.save(config.spreadsheet, data.sheetInfo, data.description);
		log.info("Sheet data cached");
	} catch (error) {
		log.warn("Failed to save cache (non-fatal)", {
			error: getErrorMessage(error),
		});
	}

	return {
		sheetInfo: data.sheetInfo,
		description: data.description,
		fromCache: false,
	};
}

// Step 2: Get conversation history from KV
export async function getHistoryStep(
	env: Bindings,
	conversationKey: string | undefined,
	log: Logger,
): Promise<HistoryOutput> {
	if (!conversationKey) {
		log.warn("Conversation key missing, skipping history read");
		return { history: [] };
	}

	const config = loadConfig(env);
	const historyRepository = createConversationHistoryRepository(
		env.sushanshan_bot,
		config.historyTtlSeconds,
		log,
	);
	const history = await historyRepository.get(conversationKey);
	log.info("History loaded", { historyLength: history.length });
	return { history };
}

// Step 4: Save conversation history to KV
export async function saveHistoryStep(
	env: Bindings,
	conversationKey: string | undefined,
	history: HistoryEntry[],
	log: Logger,
): Promise<SaveHistoryOutput> {
	if (!conversationKey) {
		log.warn("Conversation key missing, skipping history save");
		return { success: false };
	}

	try {
		const config = loadConfig(env);
		const historyRepository = createConversationHistoryRepository(
			env.sushanshan_bot,
			config.historyTtlSeconds,
			log,
		);
		await historyRepository.save(conversationKey, history);
		log.info("History saved", { historyLength: history.length });
		return { success: true };
	} catch (error) {
		log.warn("Failed to save history (non-fatal)", {
			error: getErrorMessage(error),
		});
		return { success: false };
	}
}

type ConversationOptions = {
	channel?: ChannelSource;
	resetConversation?: boolean;
	includeFacePhotos?: boolean;
	followUp?: FollowUp;
};

/**
 * Read what was said in the channel before the question. Returns null when the
 * channel cannot be read, so that the stored history is used instead.
 * Must stay inside the streaming step and out of its output: step outputs are
 * persisted, and people's chat must be neither stored nor logged.
 */
export async function readChannelLog(
	config: AppConfig,
	channel: ChannelSource,
	log: Logger,
): Promise<ChannelLog | null> {
	try {
		const messages = await fetchChannelMessages(
			config.discordToken,
			channel.channelId,
		);
		// Discord returns no messages without the permission to read history.
		if (messages.length === 0) {
			log.warn("Channel returned no messages, using stored history");
			return null;
		}
		const channelLog = buildChannelLog(messages, {
			applicationId: config.discordApplicationId,
			interactionId: channel.interactionId,
			windowSeconds: config.historyTtlSeconds,
		});
		log.info("Channel conversation loaded", {
			fetchedCount: messages.length,
			messageCount: channelLog.messageCount,
			emptyCount: channelLog.emptyCount,
			askerKnown: channelLog.asker !== undefined,
		});
		return channelLog;
	} catch (error) {
		log.warn("Failed to read channel, using stored history", {
			...getExternalErrorLogContext(error),
		});
		return null;
	}
}

// Step 3+5 combined: Stream LLM response + progressively edit Discord message
export async function streamLlmWithDiscordEditsStep(
	env: Bindings,
	token: string,
	question: string,
	message: string,
	sheetData: SheetDataOutput,
	historyOutput: HistoryOutput,
	log: Logger,
	config: AppConfig = loadConfig(env),
	metricState?: LlmStepMetricState,
	{
		channel,
		resetConversation = false,
		includeFacePhotos = false,
		followUp,
	}: ConversationOptions = {},
): Promise<StreamingLlmOutput> {
	const stepStartTime = Date.now();
	let shownQuestion = resetConversation ? markReset(question) : question;
	const discord = createDiscordWebhookClient(
		config.discordApplicationId,
		token,
		log,
	);
	const delivery = createDiscordDeliveryService(discord, log);
	const gateway = createLlmGateway(config.llm.answer, log);
	const summarySelection = gateway.capabilities.reasoningSummary
		? config.llm.summary
		: null;
	const summaryGateway = summarySelection
		? summarySelection.provider === config.llm.answer.provider
			? gateway
			: createLlmGateway(summarySelection, log)
		: null;
	const summarizer =
		summarySelection && summaryGateway
			? createThinkingSummarizer(summaryGateway, summarySelection.model, log)
			: null;
	const coordinator = new StreamCoordinator();
	// Read the channel while the first progress message is being sent.
	const channelLogPromise =
		channel && !resetConversation
			? readChannelLog(config, channel, log)
			: Promise.resolve(null);

	let editCount = 0;
	let retryCount = 0;
	let deliveryDurationMs = 0;
	let thinkingSummary = "";
	let summarizedThinkingLength = 0;
	let thinkingSummaryUsage = zeroUsage();
	let thinkingSummaryCallCount = 0;
	let thinkingSummarySuccessCount = 0;
	let thinkingSummaryDurationMs = 0;
	let thinkingSummaryRetryCount = 0;
	let answerAttemptCount = 0;
	let answerFirstTextDurationMs: number | null = null;
	let firstAnswerVisibleAt: number | null = null;

	if (followUp) {
		const askerId = (await channelLogPromise)?.askerId;
		if (askerId) shownQuestion = withAsker(question, askerId);
	}
	if (!summarizer) {
		const started = Date.now();
		const preview = await delivery.deliverPreview(
			formatThinking(shownQuestion, THINKING_FALLBACK),
		);
		deliveryDurationMs += Date.now() - started;
		editCount += preview.editCount;
		retryCount += preview.retryCount;
	}
	const channelLog = await channelLogPromise;
	const prompt = buildAnswerPrompt({
		description: sheetData.description,
		knowledge: sheetData.sheetInfo,
		// The channel already contains the bot's own answers.
		history: channelLog ? [] : normalizeHistory(historyOutput.history),
		question: message,
		...(channelLog ? { channel: channelLog } : {}),
		...(followUp ? { target: followUp.answer } : {}),
	});
	log.info("Starting LLM streaming with Discord edits", {
		provider: config.llm.answer.provider,
		model: config.llm.answer.model,
	});
	const answerStartTime = Date.now();
	for await (const event of gateway.generateStream({
		model: config.llm.answer.model,
		prompt,
		includeReasoningSummary: summarizer !== null,
		telemetry: {
			onAttempt: () => {
				answerAttemptCount++;
				if (metricState)
					metricState.answerRetryCount = Math.max(0, answerAttemptCount - 1);
			},
			onFirstText: () => {
				answerFirstTextDurationMs ??= Date.now() - answerStartTime;
				if (metricState)
					metricState.answerFirstTextDurationMs = answerFirstTextDurationMs;
			},
		},
	})) {
		if (event.type === "reasoning_summary" && !summarizer) continue;
		const decision = coordinator.handle(event, Date.now());
		if (!decision) {
			continue;
		}

		let content: string;
		if (decision.phase === "thinking") {
			if (!summarizer) continue;
			const summaryStartTime = Date.now();
			const summaryResult = await summarizer.summarize(
				thinkingSummary,
				decision.text.slice(summarizedThinkingLength),
			);
			thinkingSummaryDurationMs += Date.now() - summaryStartTime;
			thinkingSummaryCallCount++;
			thinkingSummaryRetryCount += summaryResult.retryCount ?? 0;
			thinkingSummaryUsage = addLlmUsage(
				thinkingSummaryUsage,
				summaryResult.usage,
			);
			if (metricState) {
				metricState.summaryUsage = thinkingSummaryUsage;
				metricState.summaryCallCount = thinkingSummaryCallCount;
				metricState.summarySuccessCount = thinkingSummarySuccessCount;
				metricState.summaryDurationMs = thinkingSummaryDurationMs;
				metricState.summaryRetryCount = thinkingSummaryRetryCount;
			}
			if (summaryResult.success) {
				thinkingSummary = summaryResult.text;
				summarizedThinkingLength = decision.textLength;
				thinkingSummarySuccessCount++;
				if (metricState)
					metricState.summarySuccessCount = thinkingSummarySuccessCount;
			}
			content = formatThinking(shownQuestion, summaryResult.text);
		} else {
			content = suppressLinkEmbeds(
				formatAnswer(shownQuestion, extractImages(decision.text).text),
			);
		}
		const deliveryStartTime = Date.now();
		const result = await delivery.deliverPreview(content);
		deliveryDurationMs += Date.now() - deliveryStartTime;
		editCount += result.editCount;
		retryCount += result.retryCount;

		if (result.success) {
			if (decision.phase === "response") firstAnswerVisibleAt ??= Date.now();
			coordinator.markDelivered(decision);
			log.debug("Discord message edited", {
				editCount,
				phase: decision.phase,
				contentLength: decision.textLength,
			});
		} else {
			log.warn("Intermediate Discord edit failed (non-fatal)", {
				deliveryStatus: result.status,
				failedChunks: result.failedChunks,
				statusCode: result.statusCode,
			});
		}
	}

	const streamResult = coordinator.getResult();
	const answerDurationMs = Date.now() - answerStartTime;
	if (metricState) metricState.answerDurationMs = answerDurationMs;
	const rawResponse = streamResult.response;
	if (!rawResponse.trim()) {
		const { finish } = streamResult;
		log.error("LLM returned an empty answer", {
			provider: config.llm.answer.provider,
			finish,
			thinkingLength: streamResult.thinking.length,
			reasoningTokens: streamResult.usage?.reasoningTokens,
		});
		throw new ExternalServiceError({
			service: "llm",
			provider: config.llm.answer.provider,
			operation: "validate streamed response",
			retryable: false,
			userMessage: emptyResponseUserMessage(finish),
		});
	}
	if (
		streamResult.finish.reason === "blocked" ||
		streamResult.finish.reason === "error"
	) {
		throw new ExternalServiceError({
			service: "llm",
			provider: config.llm.answer.provider,
			operation: "validate streamed response",
			retryable: false,
			userMessage: emptyResponseUserMessage(streamResult.finish),
		});
	}
	const response = normalizeDiscordText(rawResponse);
	const finalResponse =
		streamResult.finish.reason === "length"
			? `${response}\n\n（回答が出力上限に達しました。続きが必要な場合は質問を分けてください。）`
			: response;

	// Link previews stack one per row and make the answer very long, so the
	// text carries plain links and images go to a Media Gallery message.
	const { text: answerText, images } = extractImages(finalResponse);

	const finalDeliveryStartTime = Date.now();
	const finalDelivery = await delivery.deliverFinal(
		response.length === 0
			? ""
			: suppressLinkEmbeds(formatAnswer(shownQuestion, answerText)),
		// A photo result holds no text to ask about.
		followUp?.action === "photo"
			? undefined
			: buildAnswerButtons({
					includePhoto: images.length === 0 && !includeFacePhotos,
				}),
	);
	const finalDeliveredAt = Date.now();
	deliveryDurationMs += finalDeliveredAt - finalDeliveryStartTime;
	editCount += finalDelivery.editCount;
	retryCount += finalDelivery.retryCount;
	if (finalDelivery.success) firstAnswerVisibleAt ??= finalDeliveredAt;

	log.info("Final Discord delivery completed", {
		editCount,
		chunkCount: finalDelivery.chunkCount,
		deliveryStatus: finalDelivery.status,
		failedChunks: finalDelivery.failedChunks,
		responseLength: response.length,
	});

	// Images were removed from the text, so send them whenever any of the text
	// arrived. Non-fatal: throwing here would rerun the whole step, including
	// the LLM.
	const textDelivered =
		finalDelivery.status === "success" || finalDelivery.status === "partial";
	if (images.length > 0 && textDelivered) {
		const galleryStartTime = Date.now();
		const gallery = await delivery.deliverImageGallery(images);
		deliveryDurationMs += Date.now() - galleryStartTime;
		log.info("Image gallery delivery completed", {
			galleryImageCount: images.length,
			galleryStatus: gallery.status,
			failedChunks: gallery.failedChunks,
			statusCode: gallery.statusCode,
		});
	}

	return {
		response,
		updatedHistory: [
			...normalizeHistory(historyOutput.history),
			// Without the photo request and image URLs, which would make later
			// answers in the shared conversation include photos too.
			{ role: "user", text: `質問: ${question}` },
			{ role: "assistant", text: replaceImagesWithNames(response) },
		],
		usage: streamResult.usage,
		thinkingSummaryUsage:
			thinkingSummaryCallCount > 0 ? thinkingSummaryUsage : null,
		thinkingSummaryCallCount,
		thinkingSummarySuccessCount,
		thinkingSummaryDurationMs,
		thinkingSummaryRetryCount,
		answerDurationMs,
		answerFirstTextDurationMs,
		answerRetryCount: Math.max(0, answerAttemptCount - 1),
		preAnswerDurationMs: answerStartTime - stepStartTime,
		firstAnswerVisibleAt,
		finalDeliveredAt,
		editCount,
		chunkCount: finalDelivery.chunkCount,
		deliveryStatus: finalDelivery.status,
		failedChunks: finalDelivery.failedChunks,
		retryCount,
		statusCode: finalDelivery.statusCode,
		deliveryDurationMs,
	};
}

/** Compatibility export; persisted step names also remain unchanged. */
export const streamGeminiWithDiscordEditsStep = streamLlmWithDiscordEditsStep;

// Step 5: Send response to Discord webhook (used for error messages)
export async function sendDiscordResponseStep(
	env: Bindings,
	token: string,
	question: string,
	response: string | null,
	log: Logger,
	errorMessage?: string,
): Promise<DiscordResponseOutput> {
	const config = loadConfig(env);
	const discord = createDiscordWebhookClient(
		config.discordApplicationId,
		token,
		log,
	);
	const delivery = createDiscordDeliveryService(discord, log);

	const content = errorMessage
		? formatError(question, errorMessage)
		: formatAnswer(question, response ?? "");

	const result = await delivery.deliverFollowup(content);
	return {
		success: result.success,
		statusCode: result.statusCode,
		retryCount: result.retryCount,
		editCount: result.editCount,
		chunkCount: result.chunkCount,
		deliveryStatus: result.status,
		failedChunks: result.failedChunks,
	};
}

const ERROR_REPORTED_TTL_SECONDS = 60 * 60; // 1 hour

/**
 * Report an error to GitHub Issues with KV + GitHub search deduplication.
 * Non-fatal: never throws, all errors are logged as warnings.
 * Must be called OUTSIDE step.do() to avoid Workflow retry.
 */
export async function reportErrorToGitHub(
	env: Bindings,
	report: ErrorReport,
	log: Logger,
): Promise<void> {
	try {
		const config = loadConfig(env);
		if (!config.githubToken) {
			log.debug("GITHUB_TOKEN not set, skipping error report");
			return;
		}

		const github = createGitHubIssueClient(
			config.githubToken,
			log,
			config.githubRepository,
		);
		const fingerprint = github.generateFingerprint(report.errorMessage);
		const kvKey = `error_reported:${fingerprint}`;
		const deduplicationStore = createDeduplicationStore(env.sushanshan_bot);

		// Layer 1: KV deduplication
		if (await deduplicationStore.isMarked(kvKey)) {
			log.debug("Error already reported (KV cache hit)", { fingerprint });
			return;
		}

		// Layer 2: GitHub Issues search deduplication
		const isDup = await github.isDuplicate(fingerprint);
		if (isDup) {
			log.debug("Error already reported (GitHub search hit)", {
				fingerprint,
			});
			// Cache in KV to avoid repeated searches
			await deduplicationStore.mark(kvKey, ERROR_REPORTED_TTL_SECONDS);
			return;
		}

		// Create the issue
		await github.createIssue(report, fingerprint);
		await deduplicationStore.mark(kvKey, ERROR_REPORTED_TTL_SECONDS);
		log.info("Error reported to GitHub Issues", { fingerprint });
	} catch (error) {
		log.warn("Failed to report error to GitHub (non-fatal)", {
			...getExternalErrorLogContext(error),
		});
	}
}

/**
 * Retry and timeout for every step, keyed by persisted step name.
 * Cloudflare's defaults (5 retries from 10 seconds, doubling) would leave the
 * user waiting for about five minutes, so no step may rely on them.
 * Renaming a key breaks replay of in-flight Workflows.
 */
const STEP_CONFIG = {
	// The Sheets client already retries each request, so retry the step once.
	getSheetData: {
		retries: { limit: 1, delay: "2 seconds", backoff: "constant" },
		timeout: "60 seconds",
	},
	getHistory: {
		retries: { limit: 1, delay: "1 second", backoff: "constant" },
		timeout: "30 seconds",
	},
	// Never retry: a retry would regenerate an answer the user already sees.
	streamGeminiAndEditDiscord: {
		retries: { limit: 0, delay: "1 second", backoff: "exponential" },
		timeout: "120 seconds",
	},
	// The next two steps return failures instead of throwing. Their retry only
	// covers a timed-out or interrupted attempt, not a failed write or delivery.
	saveHistory: {
		retries: { limit: 1, delay: "1 second", backoff: "constant" },
		timeout: "30 seconds",
	},
	sendErrorResponse: {
		retries: { limit: 1, delay: "1 second", backoff: "constant" },
		timeout: "60 seconds",
	},
} as const satisfies Record<string, WorkflowStepConfig>;

type WorkflowStepName = keyof typeof STEP_CONFIG;

// Workflow class
export class AnswerQuestionWorkflow extends WorkflowEntrypoint<
	Bindings,
	WorkflowParams
> {
	async run(event: WorkflowEvent<WorkflowParams>, step: WorkflowStep) {
		const {
			token,
			message,
			requestId,
			conversationKey,
			includeFacePhotos = false,
			resetConversation = false,
			channel,
			followUp,
			receivedAt,
		} = event.payload;
		const log = logger.withContext({ requestId, workflowId: event.instanceId });
		const metrics = getMetricsClient(this.env, log);
		const config = loadConfig(this.env);

		log.info("Workflow started", { messageLength: message.length });
		const workflowStartTime = Date.now();
		let stepCount = 0;
		let fromCache = false;
		let currentStep: WorkflowStepName = "getSheetData";
		const latency: Omit<
			RequestLatencyMetricData,
			"requestId" | "success" | "fromCache" | "totalMs"
		> = {
			startDelayMs: elapsedSince(receivedAt, workflowStartTime),
			sheetDataMs: null,
			historyMs: null,
			preAnswerMs: null,
			llmFirstTextMs: null,
			llmTotalMs: null,
			firstAnswerVisibleMs: null,
			answerDeliveredMs: null,
			saveHistoryMs: null,
			reasoningTokens: null,
			inputTokens: null,
		};
		const recordLatency = (success: boolean) => {
			const breakdown = {
				success,
				fromCache,
				totalMs: elapsedSince(receivedAt, Date.now()),
				...latency,
			};
			metrics.recordRequestLatency({ requestId, ...breakdown });
			log.info("Request latency breakdown", breakdown);
		};

		try {
			// Step 1: Get sheet data
			const sheetDataStartTime = Date.now();
			const sheetData = await step.do(
				"getSheetData",
				STEP_CONFIG.getSheetData,
				async () => {
					return getSheetDataStep(
						this.env,
						log.withContext({ step: "getSheetData" }),
					);
				},
			);
			stepCount++;
			fromCache = sheetData.fromCache;

			const sheetDataDurationMs = Date.now() - sheetDataStartTime;
			latency.sheetDataMs = sheetDataDurationMs;

			// Record cache access metric
			metrics.recordKVCacheAccess({
				requestId,
				success: true,
				durationMs: sheetDataDurationMs,
				cacheHit: sheetData.fromCache,
				operation: "get",
			});

			// Record sheets API metric if cache was missed
			if (!sheetData.fromCache) {
				metrics.recordSheetsApiCall({
					requestId,
					success: true,
					durationMs: sheetDataDurationMs,
				});
			}

			// Step 2: Get conversation history
			currentStep = "getHistory";
			const historyStartTime = Date.now();
			const historyOutput = await step.do(
				"getHistory",
				STEP_CONFIG.getHistory,
				async () => {
					if (resetConversation) return { history: [] };
					return getHistoryStep(
						this.env,
						conversationKey,
						log.withContext({ step: "getHistory" }),
					);
				},
			);
			stepCount++;
			latency.historyMs = Date.now() - historyStartTime;

			// Step 3: Stream the selected LLM and progressively edit Discord.
			// Keep the persisted Gemini-era step ID to avoid replaying completed calls.
			currentStep = "streamGeminiAndEditDiscord";
			const llmStartTime = Date.now();
			let llmSuccess = false;
			let llmUsage: StreamingLlmOutput["usage"] = null;
			const llmMetrics = createLlmStepMetricState();
			let streamResult: StreamingLlmOutput;
			try {
				streamResult = await step.do(
					"streamGeminiAndEditDiscord",
					STEP_CONFIG.streamGeminiAndEditDiscord,
					async () => {
						return streamLlmWithDiscordEditsStep(
							this.env,
							token,
							message,
							followUp
								? buildFollowUpMessage(followUp.action, message)
								: buildQuestionMessage(message, { includeFacePhotos }),
							sheetData,
							historyOutput,
							log.withContext({ step: "streamGeminiAndEditDiscord" }),
							config,
							llmMetrics,
							{ channel, resetConversation, includeFacePhotos, followUp },
						);
					},
				);
				streamResult = normalizeStreamingOutput(streamResult);
				llmUsage = streamResult.usage;
				llmMetrics.answerDurationMs = streamResult.answerDurationMs ?? null;
				llmMetrics.answerFirstTextDurationMs =
					streamResult.answerFirstTextDurationMs ?? null;
				llmMetrics.answerRetryCount = streamResult.answerRetryCount ?? null;
				llmMetrics.summaryUsage = streamResult.thinkingSummaryUsage;
				llmMetrics.summaryCallCount = streamResult.thinkingSummaryCallCount;
				llmMetrics.summarySuccessCount =
					streamResult.thinkingSummarySuccessCount;
				llmMetrics.summaryDurationMs = streamResult.thinkingSummaryDurationMs;
				llmMetrics.summaryRetryCount =
					streamResult.thinkingSummaryRetryCount ?? null;
				llmSuccess = true;
				stepCount++;
				latency.preAnswerMs = streamResult.preAnswerDurationMs ?? null;
				latency.firstAnswerVisibleMs = elapsedSince(
					receivedAt,
					streamResult.firstAnswerVisibleAt,
				);
				latency.answerDeliveredMs = elapsedSince(
					receivedAt,
					streamResult.finalDeliveredAt,
				);
			} finally {
				latency.llmFirstTextMs = llmMetrics.answerFirstTextDurationMs;
				latency.llmTotalMs = llmMetrics.answerDurationMs;
				latency.reasoningTokens = llmUsage?.reasoningTokens ?? null;
				latency.inputTokens = llmUsage?.inputTokens ?? null;
				metrics.recordLlmCall({
					requestId,
					success: llmSuccess,
					durationMs: llmMetrics.answerDurationMs ?? Date.now() - llmStartTime,
					usage: llmUsage,
					provider: config.llm.answer.provider,
					model: config.llm.answer.model,
					purpose: "answer",
					callCount: 1,
					retryCount: llmMetrics.answerRetryCount,
					firstTextDurationMs: llmMetrics.answerFirstTextDurationMs,
				});
				if (llmMetrics.summaryCallCount > 0 && config.llm.summary) {
					metrics.recordLlmCall({
						requestId,
						success:
							llmMetrics.summarySuccessCount === llmMetrics.summaryCallCount,
						durationMs: llmMetrics.summaryDurationMs,
						usage: llmMetrics.summaryUsage,
						provider: config.llm.summary.provider,
						model: config.llm.summary.model,
						purpose: "summary",
						callCount: llmMetrics.summaryCallCount,
						retryCount: llmMetrics.summaryRetryCount,
					});
				}
			}

			metrics.recordDiscordWebhook({
				requestId,
				success: streamResult.deliveryStatus === "success",
				durationMs: streamResult.deliveryDurationMs,
				retryCount: streamResult.retryCount,
				statusCode: streamResult.statusCode,
				editCount: streamResult.editCount,
				chunkCount: streamResult.chunkCount,
				deliveryStatus: streamResult.deliveryStatus,
			});

			// Step 4: Save history
			currentStep = "saveHistory";
			const saveHistoryStartTime = Date.now();
			await step.do("saveHistory", STEP_CONFIG.saveHistory, async () => {
				// Photos add nothing that a later question could refer to.
				if (followUp?.action === "photo") return { success: true };
				return saveHistoryStep(
					this.env,
					conversationKey,
					streamResult.updatedHistory,
					log.withContext({ step: "saveHistory" }),
				);
			});
			stepCount++;
			latency.saveHistoryMs = Date.now() - saveHistoryStartTime;

			// Record workflow completion (success)
			metrics.recordWorkflowComplete({
				requestId,
				workflowId: event.instanceId,
				success: true,
				durationMs: Date.now() - workflowStartTime,
				stepCount,
				fromCache,
			});
			recordLatency(true);

			log.info("Workflow completed successfully", {
				durationMs: Date.now() - workflowStartTime,
			});
		} catch (error) {
			// Send error response to Discord
			const errorMessage = getErrorMessage(error);
			const userMessage = getUserMessage(error);
			const failureDurationMs = Date.now() - workflowStartTime;
			log.error("Workflow error", {
				step: currentStep,
				...getExternalErrorLogContext(error),
				durationMs: failureDurationMs,
			});

			// Record workflow completion (failure)
			metrics.recordWorkflowComplete({
				requestId,
				workflowId: event.instanceId,
				success: false,
				durationMs: failureDurationMs,
				stepCount,
				fromCache,
			});
			recordLatency(false);

			// Report error to GitHub Issues (non-fatal, outside step.do)
			await reportErrorToGitHub(
				this.env,
				{
					errorMessage,
					step: currentStep,
					requestId,
					workflowId: event.instanceId,
					durationMs: failureDurationMs,
					stepCount,
					timestamp: new Date().toISOString(),
				},
				log,
			);

			const discordErrorStartTime = Date.now();
			const discordErrorResult = await step.do(
				"sendErrorResponse",
				STEP_CONFIG.sendErrorResponse,
				async () => {
					return sendDiscordResponseStep(
						this.env,
						token,
						resetConversation ? markReset(message) : message,
						null,
						log.withContext({ step: "sendErrorResponse" }),
						userMessage,
					);
				},
			);

			metrics.recordDiscordWebhook({
				requestId,
				success: discordErrorResult.success,
				durationMs: Date.now() - discordErrorStartTime,
				retryCount: discordErrorResult.retryCount,
				statusCode: discordErrorResult.statusCode,
				editCount: discordErrorResult.editCount,
				chunkCount: discordErrorResult.chunkCount,
				deliveryStatus: discordErrorResult.deliveryStatus,
			});
		}
	}
}
