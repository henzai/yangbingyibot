import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("report.sh", () => {
	const dir = mkdtempSync(join(tmpdir(), "test-guard-report-"));
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
	const output = join(dir, "output");
	let base: string;
	let head: string;

	beforeAll(() => {
		git("init", "-q", "-b", "main");
		git("config", "user.name", "Test");
		git("config", "user.email", "test@example.invalid");
		mkdirSync(join(dir, "src"));
		const file = join(dir, "src/a.test.ts");
		writeFileSync(file, 'it("kept", () => { expect(true).toBe(true); });\n');
		git("add", "src");
		git("commit", "-qm", "base");
		base = git("rev-parse", "HEAD");
		git("checkout", "-qb", "pr");
		writeFileSync(file, "// removed test\n");
		git("commit", "-qam", "weaken tests");
		head = git("rev-parse", "HEAD");
		git("update-ref", "refs/pull/1/head", head);
		git("checkout", "-q", "main");
		git("remote", "add", "origin", ".");
		// Stub only the API. Unexpected requests, including comment reads, fail.
		writeFileSync(
			join(dir, "gh"),
			`#!/usr/bin/env bash
set -eu
case "$2" in
repos/owner/repo/pulls/1) echo "$PR" ;;
repos/owner/repo/commits/*/pulls) echo "[$PR]" ;;
repos/owner/repo/actions/workflows/test-guard.yml/runs\\?branch=main\\&event=workflow_run\\&status=success\\&per_page=100) echo "$RUNS" ;;
repos/owner/repo/actions/runs/42/approvals) echo "$REVIEWS" ;;
repos/owner/repo/actions/runs/99/approvals) echo "$PREVIOUS" ;;
repos/owner/repo/statuses/*) echo "$*" ;;
*) exit 90 ;;
esac
`,
			{ mode: 0o755 },
		);
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	function run(env: Record<string, string> = {}, ...args: string[]) {
		writeFileSync(output, "");
		const sha = env.HEAD_SHA ?? head;
		const pr = {
			number: 1,
			state: "open",
			head: { sha, repo: { full_name: env.REPO ?? "owner/repo" } },
			base: { ref: "main" },
			user: { login: env.AUTHOR ?? "owner" },
		};
		return execFileSync(
			"bash",
			[join(import.meta.dirname, "report.sh"), ...args],
			{
				cwd: dir,
				encoding: "utf8",
				stdio: "pipe",
				env: {
					PATH: `${dir}:${process.env.PATH}`,
					NUMBER: "1",
					GITHUB_REPOSITORY: "owner/repo",
					GITHUB_RUN_ID: "42",
					HEAD_SHA: sha,
					RUN_URL: "https://example.invalid/run",
					GITHUB_STEP_SUMMARY: join(dir, "summary"),
					GITHUB_OUTPUT: output,
					RUNNER_TEMP: dir,
					PR: JSON.stringify(pr),
					RUNS: '{"workflow_runs":[]}',
					REVIEWS: "[]",
					PREVIOUS: "[]",
					...env,
				},
			},
		);
	}

	it("publishes success without AI for a clean change", () => {
		expect(run({ HEAD_SHA: base })).toContain("state=success");
		expect(readFileSync(output, "utf8")).toBe("");
	});

	it.each([
		"owner",
		"renovate[bot]",
		"github-actions[bot]",
		"yangbingyibot-ai[bot]",
	])("requests review for a flagged change by %s", (AUTHOR) => {
		expect(run({ AUTHOR })).toContain("state=pending");
		expect(readFileSync(output, "utf8")).toBe("number=1\nreview=true\n");
		expect(readFileSync(join(dir, "findings.txt"), "utf8")).toContain(
			"src/a.test.ts",
		);
	});

	it.each([
		["fork", "owner", "fork/repo"],
		["untrusted author", "stranger", "owner/repo"],
	])(
		"requires owner approval for a flagged %s without AI",
		(_label, AUTHOR, REPO) => {
			expect(run({ AUTHOR, REPO })).toContain("state=pending");
			expect(readFileSync(output, "utf8")).toBe("number=1\nmanual=true\n");
		},
	);

	it("resolves a fork PR when workflow_run has no number", () => {
		expect(run({ NUMBER: "", REPO: "fork/repo" })).toContain("state=pending");
		expect(readFileSync(output, "utf8")).toBe("number=1\nmanual=true\n");
	});

	const reviews = (
		login = "owner",
		state = "approved",
		name = "test-guard-approval",
	) => JSON.stringify([{ user: { login }, state, environments: [{ name }] }]);
	const manual = { APPROVAL_RESULT: "success", REVIEWS: reviews() };

	it("does not publish for a superseded head, even after owner approval", () => {
		const PR = JSON.stringify({
			state: "open",
			base: { ref: "main" },
			head: { sha: base },
		});
		expect(run({ PR })).toBe("");
		expect(run({ PR, VERDICT: "approve" }, "finish")).toBe("");
		expect(() => run({ ...manual, PR }, "manual")).toThrow();
	});

	it.each([
		["implicit unprotected environment", "[]"],
		["someone else", reviews("stranger")],
		["different environment", reviews("owner", "approved", "production")],
		["rejection", reviews("owner", "rejected")],
		["API error", "invalid"],
	])("blocks approval with %s", (_label, REVIEWS) => {
		expect(() => run({ ...manual, REVIEWS }, "manual")).toThrow(
			expect.objectContaining({
				stdout: expect.stringContaining("state=failure"),
			}),
		);
	});

	it("blocks a rejected environment job regardless of history", () => {
		expect(() =>
			run({ ...manual, APPROVAL_RESULT: "failure" }, "manual"),
		).toThrow(
			expect.objectContaining({
				stdout: expect.stringContaining("state=failure"),
			}),
		);
	});

	it("accepts an owner approval for this run and exact head only", () => {
		const result = run(manual, "manual");
		expect(result).toContain(`statuses/${head} -f state=success`);
		expect(result).toContain("オーナーがテスト変更を承認");
		expect(readFileSync(output, "utf8")).toBe("");
	});

	const history = (sha: string, number = 1) =>
		JSON.stringify({
			workflow_runs: [
				{ id: 99, display_title: `Test Guard PR #${number} @ ${sha}` },
			],
		});
	it("only carries a matching run with verified owner approval", () => {
		const RUNS = history(head);
		expect(run({ RUNS, PREVIOUS: reviews() })).toContain("state=success");
		expect(run({ RUNS, PREVIOUS: reviews("stranger") })).toContain(
			"state=pending",
		);
		expect(run({ RUNS: history(base), PREVIOUS: reviews() })).toContain(
			"state=pending",
		);
		expect(run({ RUNS: history(head, 2), PREVIOUS: reviews() })).toContain(
			"state=pending",
		);
		expect(
			run({ RUNS: history(head.slice(0, 7)), PREVIOUS: reviews() }),
		).toContain("state=pending");
	});

	it("runs the reviewer without GitHub credentials and exports only a validated verdict", () => {
		expect(run()).toContain("state=pending");
		writeFileSync(
			join(dir, "claude"),
			`#!/usr/bin/env bash
set -eu
test -z "\${GH_TOKEN:-}" && test -z "\${GITHUB_OUTPUT:-}" || exit 1
jq -e '(.findings | length) == 2 and (.patch | contains("-it("))' >/dev/null
echo '{"type":"result","subtype":"success","is_error":false,"structured_output":{"decisions":[{"number":1,"verdict":"approve","reason":"a"},{"number":2,"verdict":"reject","reason":"b"}]}}'
`,
			{ mode: 0o755 },
		);
		writeFileSync(output, "");
		execFileSync(process.execPath, [join(import.meta.dirname, "review.ts")], {
			cwd: dir,
			stdio: "pipe",
			env: {
				PATH: process.env.PATH,
				HEAD_SHA: head,
				GH_TOKEN: "unused",
				CLAUDE_CODE_OAUTH_TOKEN: "unused",
				RUNNER_TEMP: dir,
				GITHUB_STEP_SUMMARY: join(dir, "summary"),
				GITHUB_OUTPUT: output,
			},
		});
		expect(readFileSync(output, "utf8")).toBe("verdict=reject\n");
		expect(readFileSync(join(dir, "summary"), "utf8")).toContain(
			"2. 要確認 — b",
		);
	});

	it.each([
		["approve", "success"],
		["reject", "pending"],
		["unknown", "pending"],
	])("publishes %s only for the reviewed SHA", (VERDICT, state) => {
		expect(run({ VERDICT }, "finish")).toContain(
			`statuses/${head} -f state=${state}`,
		);
		expect(readFileSync(output, "utf8")).toBe(
			VERDICT === "approve" ? "" : "manual=true\n",
		);
	});
});
