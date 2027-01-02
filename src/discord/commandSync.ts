import { overwriteCommands } from "../clients/discord";
import { loadConfig } from "../config";
import type { Bindings } from "../contracts";
import { getExternalErrorLogContext } from "../utils/errors";
import type { Logger } from "../utils/logger";
import commands from "./commands.json";

const REGISTERED_COMMANDS_KEY = "discord_commands:registered_hash";

async function hashCommands(applicationId: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(JSON.stringify([applicationId, commands])),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

/**
 * Register the slash commands when their definition differs from the one
 * registered last. Never throws: the next scheduled run tries again.
 */
export async function syncCommands(env: Bindings, log: Logger): Promise<void> {
	try {
		const config = loadConfig(env);
		const hash = await hashCommands(config.discordApplicationId);
		if ((await env.sushanshan_bot.get(REGISTERED_COMMANDS_KEY)) === hash) {
			return;
		}
		await overwriteCommands(
			config.discordToken,
			config.discordApplicationId,
			commands,
		);
		await env.sushanshan_bot.put(REGISTERED_COMMANDS_KEY, hash);
		log.info("Slash commands registered", {
			commands: commands.map(({ name }) => name),
		});
	} catch (error) {
		log.error("Failed to register slash commands", {
			...getExternalErrorLogContext(error),
		});
	}
}
