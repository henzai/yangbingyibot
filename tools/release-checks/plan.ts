// Plan only the checks that follow a successful guarded deploy. No network I/O.
import { execFileSync } from "node:child_process";

const answerOnly = new Set([
	"src/clients/discord.ts",
	"src/clients/spreadSheet.ts",
	"src/llm/promptBuilder.ts",
	"src/llm/streamCoordinator.ts",
	"src/llm/thinkingSummarizer.ts",
	"src/llm/usage.ts",
	"src/repositories/conversationHistory.ts",
	"src/repositories/sheetCache.ts",
	"src/utils/compactSheet.ts",
	"src/utils/requestId.ts",
]);

const nonRuntimeFiles = new Set([
	".github/workflows/claude-code-review.yml",
	".github/workflows/claude.yml",
	".github/workflows/issue-triage.yml",
	".github/workflows/readme-sync.yml",
	".github/workflows/renovate-autofix.yml",
	".github/workflows/renovate-watch.yml",
	".github/workflows/security-update.yml",
	".github/workflows/test-guard.yml",
	"biome.json",
	"renovate.json",
	"vitest.config.mts",
	"vitest.eval.config.mts",
	"tsconfig.eval.json",
	"worker-configuration.d.ts",
]);

function outsideWorker(path: string): boolean {
	return (
		nonRuntimeFiles.has(path) ||
		/^[^/]+\.md$/.test(path) ||
		/^(docs|\.agents|\.claude)\//.test(path) ||
		/^(src|tools)\/.*\.test\.ts$/.test(path) ||
		/^tools\/(ai-github|llm-eval|release-checks|renovate-watch|security-update|test-guard)\//.test(
			path,
		)
	);
}

export function planChecks(paths: string[]) {
	let discord = false;
	let scheduled = false;
	for (const path of paths) {
		if (outsideWorker(path)) continue;
		if (path === "src/health.ts") {
			scheduled = true;
		} else if (
			answerOnly.has(path) ||
			/^src\/(discord|middleware|responses|workflows)\//.test(path)
		) {
			discord = true;
		} else {
			// Shared dependencies, build/deploy inputs and unknown paths.
			return { discord: true, scheduled: true, logs: true };
		}
	}
	return { discord, scheduled, logs: discord || scheduled };
}

if (import.meta.main) {
	const revisions = process.argv.slice(2);
	if (
		revisions.length !== 2 ||
		revisions[0] === revisions[1] ||
		revisions.some((rev) => !/^[a-f0-9]{40}$/.test(rev))
	) {
		throw new Error("Expected distinct previous and target full commit SHAs");
	}
	// Include both sides of moves, including a runtime file renamed into docs.
	const paths = execFileSync(
		"git",
		["diff", "--name-only", "--no-renames", "-z", ...revisions, "--"],
		{ encoding: "utf8" },
	)
		.split("\0")
		.filter(Boolean);
	console.log(JSON.stringify(planChecks(paths)));
}
