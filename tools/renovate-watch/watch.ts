// Reports Renovate pull requests that stopped moving in a single Issue.
// Runs directly on Node (type stripping) without `npm ci`.
import { spawnSync } from "node:child_process";

/** An item of `statusCheckRollup`: a check run or a commit status. */
export type Check = {
	name?: string;
	context?: string;
	conclusion?: string;
	state?: string;
	startedAt?: string;
	completedAt?: string;
};

export type PullRequest = {
	number: number;
	title: string;
	body: string;
	createdAt: string;
	statusCheckRollup: Check[];
};

export type Stalled = { number: number; title: string; reason: string };
export type Issue = { number: number; body: string };
export type Plan =
	| { action: "none" }
	| { action: "create" | "update"; body: string; added: Stalled[] }
	| { action: "close" };

const HOUR = 60 * 60 * 1000;
/** Leaves time for the Claude auto-fix to push and for CI to run again. */
const FAILURE_GRACE = 2 * HOUR;
const AUTOMERGE_LIMIT_DAYS = 3;
const FAILED = new Set([
	"FAILURE",
	"ERROR",
	"TIMED_OUT",
	"CANCELLED",
	"ACTION_REQUIRED",
	"STARTUP_FAILURE",
]);

const label = (check: Check) => check.name ?? check.context ?? "unknown";
const time = (value: string | undefined) => Date.parse(value ?? "") || 0;

/** A re-run adds another entry with the same name, so only the last counts. */
function latestChecks(checks: Check[]): Check[] {
	const latest = new Map<string, Check>();
	for (const check of checks) {
		const known = latest.get(label(check));
		if (!known || time(check.startedAt) >= time(known.startedAt)) {
			latest.set(label(check), check);
		}
	}
	return [...latest.values()];
}

export function findStalled(pulls: PullRequest[], now: number): Stalled[] {
	return pulls.flatMap(({ number, title, body, createdAt, ...pull }) => {
		const failed = latestChecks(pull.statusCheckRollup).filter((check) =>
			FAILED.has(check.conclusion || check.state || ""),
		);
		if (failed.length > 0) {
			const last = Math.max(
				...failed.map((check) => time(check.completedAt ?? check.startedAt)),
			);
			if (now - last < FAILURE_GRACE) return [];
			const names = failed.map(label).sort().join(", ");
			return [{ number, title, reason: `チェックが失敗したまま（${names}）` }];
		}
		// Updates without automerge, such as major versions, wait for the user.
		const automerge = body.includes("**Automerge**: Enabled.");
		const days = Math.floor((now - time(createdAt)) / (24 * HOUR));
		if (automerge && days >= AUTOMERGE_LIMIT_DAYS) {
			return [{ number, title, reason: `自動マージされないまま${days}日経過` }];
		}
		return [];
	});
}

const formatLine = ({ number, title, reason }: Stalled) =>
	`- #${number} ${title}: ${reason}`;

export function planIssue(
	issue: Issue | undefined,
	stalled: Stalled[],
	runUrl: string,
): Plan {
	if (stalled.length === 0) return { action: issue ? "close" : "none" };
	const body = [
		"次のRenovateのPRは自動では進みません。内容を確認してください。",
		"",
		...stalled.map(formatLine),
		"",
		`最終確認: ${runUrl}`,
	].join("\n");
	if (!issue) return { action: "create", body, added: stalled };
	const added = stalled.filter(
		({ number }) => !issue.body.includes(`- #${number} `),
	);
	return { action: "update", body, added };
}

function gh(...args: string[]): string {
	const result = spawnSync("gh", args, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "inherit"],
	});
	if (result.status !== 0) {
		throw new Error(`gh ${args[0]} ${args[1]} failed`);
	}
	return result.stdout;
}

const ISSUE_LABEL = "renovate-stalled";

function main(): void {
	const dryRun = process.argv.includes("--dry-run");
	const pulls: PullRequest[] = JSON.parse(
		gh(
			...["pr", "list", "--state", "open", "--limit", "100"],
			...["--author", "app/renovate"],
			...["--json", "number,title,body,createdAt,statusCheckRollup"],
		),
	);
	const [issue]: Issue[] = JSON.parse(
		gh(
			...["issue", "list", "--state", "open", "--label", ISSUE_LABEL],
			...["--json", "number,body"],
		),
	);
	const stalled = findStalled(pulls, Date.now());
	const plan = planIssue(issue, stalled, process.env.RUN_URL ?? "local");
	console.log(`Open: ${pulls.length}, stalled: ${stalled.length}`);
	console.log(JSON.stringify(plan, null, 2));
	if (dryRun || plan.action === "none") return;

	if (plan.action === "create") {
		gh(
			...["label", "create", ISSUE_LABEL, "--force", "--color", "d93f0b"],
			...["--description", "Renovate pull requests that stopped moving"],
		);
		const owner = process.env.GITHUB_REPOSITORY_OWNER;
		gh(
			...["issue", "create", "--label", ISSUE_LABEL, "--body", plan.body],
			...["--title", "[Renovate] 自動更新が止まっています"],
			...(owner ? ["--assignee", owner] : []),
		);
		return;
	}
	const number = String(issue.number);
	if (plan.action === "close") {
		const comment = "止まっているPRはなくなりました。";
		gh("issue", "close", number, "--comment", comment);
		return;
	}
	gh("issue", "edit", number, "--body", plan.body);
	// Editing the body notifies nobody, so announce new entries in a comment.
	if (plan.added.length > 0) {
		const lines = plan.added.map(formatLine).join("\n");
		gh("issue", "comment", number, "--body", `新しく止まったPR:\n${lines}`);
	}
}

if (import.meta.main) main();
