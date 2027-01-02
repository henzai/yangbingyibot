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
		// Run the real comment filter, but never contact GitHub.
		writeFileSync(
			join(dir, "gh"),
			`#!/usr/bin/env bash
set -eu
case "$2" in
repos/owner/repo/pulls/1) echo "$PR" ;;
--paginate) jq -r "$5" <<<"$COMMENTS" ;;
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
					GITHUB_EVENT_NAME: "workflow_run",
					HEAD_SHA: sha,
					RUN_URL: "https://example.invalid/run",
					GITHUB_STEP_SUMMARY: join(dir, "summary"),
					GITHUB_OUTPUT: output,
					RUNNER_TEMP: dir,
					PR: JSON.stringify(pr),
					COMMENTS: "[]",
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
		expect(readFileSync(output, "utf8")).toBe("review=true\n");
		expect(readFileSync(join(dir, "findings.txt"), "utf8")).toContain(
			"src/a.test.ts",
		);
	});

	it.each([
		["fork", "owner", "fork/repo"],
		["untrusted author", "stranger", "owner/repo"],
	])("fails a flagged %s without requesting review", (_label, AUTHOR, REPO) => {
		expect(run({ AUTHOR, REPO })).toContain("state=failure");
		expect(readFileSync(output, "utf8")).toBe("");
	});

	it("does not publish for a superseded head", () => {
		expect(run({ PR: JSON.stringify({ head: { sha: base } }) })).toBe("");
	});

	const comment = (login: string, edited = false) =>
		JSON.stringify([
			{
				user: { login },
				created_at: "a",
				updated_at: edited ? "b" : "a",
				body: `/approve-test-change ${head}`,
			},
		]);
	it("does not overwrite a verdict for an invalid comment", () => {
		for (const COMMENTS of [comment("stranger"), comment("owner", true)]) {
			expect(
				run({
					GITHUB_EVENT_NAME: "issue_comment",
					COMMENTS,
					HEAD_SHA: "",
					PR: JSON.stringify({ head: { sha: head } }),
				}),
			).toBe("");
		}
	});

	it("accepts an owner approval for the exact head", () => {
		const result = run({ COMMENTS: comment("owner") });
		expect(result).toContain("state=success");
		expect(result).toContain("承認済み");
		expect(readFileSync(output, "utf8")).toBe("");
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
		["reject", "failure"],
		["unknown", "error"],
	])("publishes %s only for the reviewed SHA", (VERDICT, state) => {
		expect(run({ VERDICT }, "finish")).toContain(
			`statuses/${head} -f state=${state}`,
		);
	});
});
