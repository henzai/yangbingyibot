import type { LlmMessage } from "./llm/types";

export type HistoryEntry = LlmMessage;

/** Where and when a question was asked, for reading the channel around it. */
export type ChannelSource = {
	channelId: string;
	interactionId: string;
};

/** Buttons below an answer. */
export type AnswerAction = "follow" | "photo" | "detail";

/** The answer whose button was pressed, and what to do with it. */
export type FollowUp = {
	action: AnswerAction;
	/** Text of the message with the button, which outlives any history. */
	answer: string;
};

export type ParsedButtonPress = {
	token: string;
	messageId: string;
	question: string;
	conversationKey: string;
	channel?: ChannelSource;
	followUp: FollowUp;
};

export type ParsedDiscordAskCommand = {
	token: string;
	question: string;
	includeFacePhotos: boolean;
	resetConversation: boolean;
	conversationKey: string;
	/** Absent in DMs, which use only the stored history. */
	channel?: ChannelSource;
};

// Workflow event payload shared by the Worker boundary and Workflow entrypoint.
export interface WorkflowParams {
	token: string;
	message: string;
	requestId: string;
	conversationKey: string;
	/** Absent on instances created before the `photo` option existed. */
	includeFacePhotos?: boolean;
	/** Absent on instances created before the `reset` option existed. */
	resetConversation?: boolean;
	/** Absent in DMs and on instances created before channel reading existed. */
	channel?: ChannelSource;
	/** Set when the question came from a button below an answer. */
	followUp?: FollowUp;
	/**
	 * Epoch ms when the Worker accepted the interaction, for latency metrics.
	 * Absent on instances created before this field existed.
	 */
	receivedAt?: number;
}

/**
 * Cloudflare bindings and optional runtime configuration.
 *
 * This module is deliberately dependency-free so clients and Workflows can share
 * contracts without importing each other.
 */
export type Bindings = {
	DISCORD_TOKEN: string;
	DISCORD_PUBLIC_KEY: string;
	DISCORD_APPLICATION_ID: string;
	GEMINI_API_KEY?: string;
	OPENAI_API_KEY?: string;
	GOOGLE_SERVICE_ACCOUNT: string;
	sushanshan_bot: KVNamespace;
	ANSWER_QUESTION_WORKFLOW: Workflow<WorkflowParams>;
	METRICS?: AnalyticsEngineDataset;
	CF_VERSION_METADATA?: WorkerVersionMetadata;
	GITHUB_TOKEN?: string;
	GEMINI_MODEL?: string;
	GEMINI_SUMMARY_MODEL?: string;
	LLM_PROVIDER?: string;
	LLM_MODEL?: string;
	LLM_SUMMARY_ENABLED?: string;
	LLM_SUMMARY_PROVIDER?: string;
	LLM_SUMMARY_MODEL?: string;
	GOOGLE_SPREADSHEET_ID?: string;
	GOOGLE_DATA_SHEET_NAME?: string;
	GOOGLE_DESCRIPTION_SHEET_NAME?: string;
	GITHUB_REPOSITORY?: string;
	HISTORY_TTL_SECONDS?: string;
};
