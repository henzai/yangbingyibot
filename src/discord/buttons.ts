import type { AnswerAction } from "../contracts";

const ACTION_ROW_TYPE = 1;
const BUTTON_TYPE = 2;
const TEXT_INPUT_TYPE = 4;
const LABEL_TYPE = 18;
const SECONDARY_STYLE = 2;
const SHORT_INPUT_STYLE = 1;
const CUSTOM_ID_PREFIX = "answer:";

// Discord's limit for a text input. Shorter than the limit of /ask.
const MAX_INPUT_LENGTH = 4000;
export const QUESTION_MODAL_ID = "answer-question";
export const QUESTION_INPUT_ID = "question";

/** Button labels, also shown as the question that the new answer quotes. */
export const ACTION_LABELS: Record<AnswerAction, string> = {
	follow: "続けて聞く",
	photo: "写真を見る",
	detail: "もっと詳しく",
};

export interface DiscordActionRow {
	type: number;
	components: {
		type: number;
		style: number;
		label: string;
		custom_id: string;
	}[];
}

export function buildAnswerButtons({
	includePhoto,
}: {
	includePhoto: boolean;
}): DiscordActionRow[] {
	const actions: AnswerAction[] = includePhoto
		? ["follow", "photo", "detail"]
		: ["follow", "detail"];
	return [
		{
			type: ACTION_ROW_TYPE,
			components: actions.map((action) => ({
				type: BUTTON_TYPE,
				style: SECONDARY_STYLE,
				label: ACTION_LABELS[action],
				custom_id: `${CUSTOM_ID_PREFIX}${action}`,
			})),
		},
	];
}

export function parseButtonId(customId: unknown): AnswerAction | undefined {
	return (Object.keys(ACTION_LABELS) as AnswerAction[]).find(
		(action) => customId === `${CUSTOM_ID_PREFIX}${action}`,
	);
}

export function buildQuestionModal() {
	return {
		custom_id: QUESTION_MODAL_ID,
		title: ACTION_LABELS.follow,
		components: [
			{
				type: LABEL_TYPE,
				label: "この回答の続きとして聞く",
				component: {
					type: TEXT_INPUT_TYPE,
					custom_id: QUESTION_INPUT_ID,
					style: SHORT_INPUT_STYLE,
					max_length: MAX_INPUT_LENGTH,
					required: true,
				},
			},
		],
	};
}
