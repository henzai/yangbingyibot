export const DISCORD_CONTENT_LIMIT = 2000;
const PREFERRED_BOUNDARY_MIN_FILL_RATIO = 0.8;

export function normalizeDiscordText(content: string): string {
	return content.replace(/<br\s*\/?>/gi, "\n");
}

export function formatAnswer(question: string, answer: string): string {
	return `> ${question}\n${normalizeDiscordText(answer)}`;
}

export function formatThinking(question: string, summary: string): string {
	return `> ${question}\n:thought_balloon: ${summary}`;
}

export function formatError(question: string, errorMessage: string): string {
	return `> ${question}\n:rotating_light: エラーが発生しました: ${errorMessage}`;
}

/**
 * Show who pressed a button. Discord names the user of a command, but not of a
 * button. Messages never ping, so this only displays the name.
 */
export function withAsker(question: string, userId: string): string {
	return `${question}（<@${userId}>）`;
}

export const ASKER_MENTION = /（<@\d+>）/g;

const RESET_MARK = "🔄";

/**
 * Mark a question that starts a new topic. The mark stays in the channel, so
 * later questions can tell where the topic began.
 */
export function markReset(question: string): string {
	return `${RESET_MARK} ${question}`;
}

export function isResetAnswer(content: string): boolean {
	return content.startsWith(`> ${RESET_MARK} `);
}

/** Progress and error messages, which hold no answer. */
export function isUnfinishedAnswer(content: string): boolean {
	return /\n(?::thought_balloon: |💭 |(?::rotating_light:|🚨) エラーが発生しました)[^\n]*$/u.test(
		content,
	);
}

function safeCodePointBoundary(content: string, end: number): number {
	if (end <= 0 || end >= content.length) {
		return end;
	}

	const previous = content.charCodeAt(end - 1);
	const next = content.charCodeAt(end);
	const splitsSurrogatePair =
		previous >= 0xd800 &&
		previous <= 0xdbff &&
		next >= 0xdc00 &&
		next <= 0xdfff;

	return splitsSurrogatePair ? end - 1 : end;
}

/**
 * Split Discord content without dropping delimiters or splitting a Unicode code
 * point. The limit is measured in UTF-16 code units, which is the conservative
 * interpretation of Discord's content limit.
 */
export function splitContent(
	content: string,
	limit = DISCORD_CONTENT_LIMIT,
): string[] {
	if (!Number.isInteger(limit) || limit <= 0) {
		throw new RangeError("Discord content limit must be a positive integer");
	}
	if (content.length === 0) {
		return [];
	}

	const chunks: string[] = [];
	let remaining = content;

	while (remaining.length > limit) {
		const hardBoundary = safeCodePointBoundary(remaining, limit);
		if (hardBoundary === 0) {
			throw new RangeError(
				"Discord content limit is too small for the first Unicode code point",
			);
		}

		const lastNewline = remaining.lastIndexOf("\n", hardBoundary - 1);
		const lastSpace = remaining.lastIndexOf(" ", hardBoundary - 1);
		const minimumPreferredBoundary = Math.floor(
			hardBoundary * PREFERRED_BOUNDARY_MIN_FILL_RATIO,
		);
		const splitAt =
			lastNewline >= 0 && lastNewline + 1 >= minimumPreferredBoundary
				? lastNewline + 1
				: lastSpace >= 0 && lastSpace + 1 >= minimumPreferredBoundary
					? lastSpace + 1
					: hardBoundary;

		chunks.push(remaining.slice(0, splitAt));
		remaining = remaining.slice(splitAt);
	}

	if (remaining.length > 0) {
		chunks.push(remaining);
	}

	return chunks;
}
