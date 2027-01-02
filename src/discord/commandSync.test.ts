import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bindings } from "../contracts";
import type { Logger } from "../utils/logger";

vi.mock("../clients/discord", () => ({ overwriteCommands: vi.fn() }));

import { overwriteCommands } from "../clients/discord";
import { syncCommands } from "./commandSync";
import commands from "./commands.json";

const log = { info: vi.fn(), error: vi.fn() } as unknown as Logger;

function createEnv(overrides: Partial<Bindings> = {}) {
	const store = new Map<string, string>();
	const kv = {
		get: vi.fn(async (key: string) => store.get(key) ?? null),
		put: vi.fn(async (key: string, value: string) => {
			store.set(key, value);
		}),
	};
	const env = {
		DISCORD_TOKEN: "test-token",
		DISCORD_PUBLIC_KEY: "test-public-key",
		DISCORD_APPLICATION_ID: "test-app-id",
		GEMINI_API_KEY: "test-gemini-key",
		GOOGLE_SERVICE_ACCOUNT: "{}",
		sushanshan_bot: kv as unknown as KVNamespace,
		...overrides,
	} as Bindings;
	return { env, kv, store };
}

describe("syncCommands", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(overwriteCommands).mockResolvedValue(undefined);
	});

	it("registers the definition once and skips it while unchanged", async () => {
		const { env } = createEnv();

		await syncCommands(env, log);
		await syncCommands(env, log);

		expect(overwriteCommands).toHaveBeenCalledExactlyOnceWith(
			"test-token",
			"test-app-id",
			commands,
		);
	});

	it("registers again when another definition was registered last", async () => {
		const { env, store } = createEnv();
		await syncCommands(env, log);
		const [key] = [...store.keys()];
		store.set(key as string, "other-hash");

		await syncCommands(env, log);

		expect(overwriteCommands).toHaveBeenCalledTimes(2);
	});

	it("tries again on the next run after a failure", async () => {
		const { env, kv } = createEnv();
		vi.mocked(overwriteCommands).mockRejectedValueOnce(new Error("rejected"));

		await expect(syncCommands(env, log)).resolves.toBeUndefined();
		expect(kv.put).not.toHaveBeenCalled();
		expect(log.error).toHaveBeenCalledOnce();

		await syncCommands(env, log);
		expect(overwriteCommands).toHaveBeenCalledTimes(2);
		expect(kv.put).toHaveBeenCalledOnce();
	});

	it("does not throw when the configuration is invalid", async () => {
		const { env } = createEnv({ DISCORD_TOKEN: "" });

		await expect(syncCommands(env, log)).resolves.toBeUndefined();
		expect(overwriteCommands).not.toHaveBeenCalled();
	});
});

describe("command definition", () => {
	it("defines /ask with the options that the parser reads", () => {
		expect(commands.map(({ name }) => name)).toEqual(["ask"]);
		expect(
			commands[0]?.options.map(({ name, type, required }) => [
				name,
				type,
				required,
			]),
		).toEqual([
			["question", 3, true],
			["photo", 5, false],
			["reset", 5, false],
		]);
	});
});
