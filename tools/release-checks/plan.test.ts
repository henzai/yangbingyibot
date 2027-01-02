import { describe, expect, it } from "vitest";
import { planChecks } from "./plan";

describe("post-deploy checks", () => {
	it("skips extra checks for tests, documentation and unrelated automation", () => {
		expect(
			planChecks([
				"AGENTS.md",
				".agents/skills/example/agents/openai.yaml",
				"src/index.test.ts",
				"src/discord/interaction.test.ts",
				"tools/release-checks/plan.ts",
				".github/workflows/renovate-watch.yml",
			]),
		).toEqual({ discord: false, scheduled: false, logs: false });
	});

	it("checks answers without waiting for cron for changes confined to /ask", () => {
		expect(
			planChecks([
				"src/clients/spreadSheet.ts",
				"src/discord/delivery.ts",
				"src/workflows/answerQuestionWorkflow.ts",
				"src/llm/streamCoordinator.ts",
				"src/health.test.ts",
			]),
		).toEqual({ discord: true, scheduled: false, logs: true });
	});

	it("checks a health-only change without sending a Discord command", () => {
		expect(planChecks(["src/health.ts", "src/index.test.ts"])).toEqual({
			discord: false,
			scheduled: true,
			logs: true,
		});
	});

	it("combines the requirements of both paths", () => {
		expect(planChecks(["src/health.ts", "src/discord/images.ts"])).toEqual({
			discord: true,
			scheduled: true,
			logs: true,
		});
	});

	it.each([
		"src/index.ts",
		"src/config.ts",
		"src/llm/providers/openai.ts",
		"src/repositories/deduplicationStore.ts",
		"src/utils/retry.ts",
		"wrangler.toml",
		"package.json",
		"package-lock.json",
		".github/workflows/ci.yml",
		"tools/deploy-guard/deploy.ts",
		"unknown",
	])("keeps both checks for %s", (path) => {
		expect(planChecks(["README.md", path])).toEqual({
			discord: true,
			scheduled: true,
			logs: true,
		});
	});
});
