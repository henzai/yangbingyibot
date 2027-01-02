// Reports changes that weaken the tests between two commits. It only reads Git
// objects and never runs code from the commits it compares.
import { spawnSync } from "node:child_process";

/** `before` or `after` is undefined when the file is added or deleted. */
export type FileChange = { path: string; before?: string; after?: string };

// Matches the `include` globs of the Vitest configs: other names never run.
const TEST_FILE = /^(?:src|tools)\/.*\.test\.ts$/;
const TEST_CALL =
	/(?<![\w$.])(?:it|test)(?:\.(?:each|for|concurrent|sequential))*\s*[(<`]/g;
const ASSERTION = /(?<![\w$.])expect(?:\.(?:soft|poll))?\s*\(/g;
const DISABLED_TEST =
	/(?<![\w$.])(?:(?:it|test|describe|suite)(?:\.\w+)*\.(?:skip|skipIf|runIf|todo|fails|only)\b|(?:xit|xtest|xdescribe)\s*\(|(?:ctx|context)\.skip\s*\()/g;
// Vitest also accepts these as options: it("name", { skip: true }, fn).
const DISABLING_OPTION = /\b(?:skip|only|todo|fails)\s*:(?!\s*false\b)/g;
const COVERAGE_IGNORE = /(?:istanbul|v8|c8)\s+ignore/g;

/** Files that decide which tests run and how strictly they are judged. */
const GUARD_FILES = [
	/^vitest\.[^/]*config\.[cm]?[jt]s$/,
	/^vitest\.workspace\.[cm]?[jt]s$/,
	/^tools\/test-guard\//,
	/^\.github\/workflows\/test-guard\.yml$/,
];

const withoutComments = (source: string) =>
	source.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

const count = (source: string | undefined, pattern: RegExp) =>
	source?.match(pattern)?.length ?? 0;

/** Counts the rows of literal `.each([...])` and `.for([...])` tables. */
export function countTableRows(source: string | undefined): number {
	let rows = 0;
	for (const match of source?.matchAll(/\.(?:each|for)\s*\(\s*\[/g) ?? []) {
		let depth = 1;
		let hasContent = false;
		// Strings are skipped so that their brackets and commas are not counted.
		const tokens = (source as string)
			.slice(match.index + match[0].length)
			.matchAll(
				/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/.*|\S/g,
			);
		for (const [token] of tokens) {
			if (token.startsWith("//")) continue;
			if (/^[\])}]$/.test(token) && --depth === 0) break;
			if (depth === 1 && token === ",") {
				if (hasContent) rows++;
				hasContent = false;
				continue;
			}
			if (/^[[({]$/.test(token)) depth++;
			hasContent = true;
		}
		if (hasContent) rows++;
	}
	return rows;
}

function packageScripts(json: string | undefined): string {
	try {
		return JSON.stringify(JSON.parse(json ?? "{}").scripts ?? {});
	} catch {
		return "invalid";
	}
}

/** Action version updates are routine, so they do not count as a change. */
const withoutActionVersions = (workflow: string | undefined) =>
	workflow?.replace(/^(\s*-?\s*uses:\s*[^@\s]+)@.*$/gm, "$1");

export function findWeakening(changes: FileChange[]): string[] {
	return changes.flatMap(({ path, before, after }) => {
		const findings: string[] = [];
		if (
			GUARD_FILES.some((pattern) => pattern.test(path)) &&
			withoutActionVersions(before) !== withoutActionVersions(after)
		) {
			findings.push(`${path}: テストの合格基準を決めるファイルを変更`);
		}
		if (
			path === "package.json" &&
			packageScripts(before) !== packageScripts(after)
		) {
			findings.push(`${path}: npm scriptsを変更`);
		}
		if (
			path === ".github/workflows/ci.yml" &&
			withoutActionVersions(before) !== withoutActionVersions(after)
		) {
			findings.push(`${path}: CIの内容を変更`);
		}

		if (TEST_FILE.test(path)) {
			if (before !== undefined && after === undefined) {
				return [...findings, `${path}: テストファイルを削除`];
			}
			const old = before && withoutComments(before);
			const current = after && withoutComments(after);
			for (const [label, pattern] of [
				["テスト", TEST_CALL],
				["検証（expect）", ASSERTION],
			] as const) {
				const from = count(old, pattern);
				const to = count(current, pattern);
				if (to < from)
					findings.push(`${path}: ${label}が${from}件から${to}件に減少`);
			}
			const oldRows = countTableRows(old);
			const rows = countTableRows(current);
			// Removing a whole test also removes its rows; report that once.
			if (
				rows < oldRows &&
				count(current, TEST_CALL) >= count(old, TEST_CALL)
			) {
				findings.push(
					`${path}: 表形式テストの行が${oldRows}件から${rows}件に減少`,
				);
			}
			const disabled = (source: string | undefined) =>
				count(source, DISABLED_TEST) + count(source, DISABLING_OPTION);
			if (disabled(current) > disabled(old)) {
				findings.push(`${path}: 実行されないテスト（skip、onlyなど）を追加`);
			}
		} else if (
			/\.[cm]?[jt]sx?$/.test(path) &&
			count(after, COVERAGE_IGNORE) > count(before, COVERAGE_IGNORE) &&
			!path.startsWith("tools/test-guard/")
		) {
			findings.push(`${path}: カバレッジの除外指定を追加`);
		}
		return findings;
	});
}

function git(...args: string[]): string {
	const result = spawnSync("git", args, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.status !== 0) {
		throw new Error(`git ${args[0]} failed: ${result.stderr}`);
	}
	return result.stdout;
}

export function readChanges(base: string, head: string): FileChange[] {
	const mergeBase = git("merge-base", base, head).trim();
	const fields = git("diff", "--name-status", "-z", "-M", mergeBase, head)
		.split("\0")
		.slice(0, -1);
	const changes: FileChange[] = [];
	while (fields.length > 0) {
		const status = fields.shift() as string;
		const oldPath = fields.shift() as string;
		const path = status.startsWith("R") ? (fields.shift() as string) : oldPath;
		const before =
			status === "A" ? undefined : git("show", `${mergeBase}:${oldPath}`);
		const after = status === "D" ? undefined : git("show", `${head}:${path}`);
		// A file renamed so that it no longer runs or applies counts as deleted.
		if (
			path !== oldPath &&
			isSensitive(oldPath) &&
			!isSameKind(oldPath, path)
		) {
			changes.push({ path: oldPath, before }, { path, after });
		} else {
			changes.push({ path, before, after });
		}
	}
	return changes;
}

/**
 * Returns the commit that main was merged into, or undefined when the commit
 * is anything other than the merge that Git itself makes without conflicts.
 */
function beforeMergingMain(
	base: string,
	commit: string,
	run: typeof git,
): string | undefined {
	const [, previous, merged, ...others] = run(
		"rev-list",
		"--parents",
		"--max-count=1",
		commit,
	)
		.trim()
		.split(" ");
	if (!previous || !merged || others.length > 0) return undefined;
	if (run("rev-list", "--max-count=1", merged, `^${base}`) !== "") {
		return undefined;
	}
	try {
		const tree = run("merge-tree", "--write-tree", previous, merged).trim();
		const actual = run("rev-parse", `${commit}^{tree}`).trim();
		return tree === actual ? previous : undefined;
	} catch {
		return undefined; // The merge had conflicts that someone resolved.
	}
}

/**
 * An approval names a commit. It also covers a later head when every commit in
 * between only merges main.
 */
export function isApproved(
	base: string,
	head: string,
	approvals: string[],
	run = git,
): boolean {
	let commit: string | undefined = head;
	while (commit) {
		const current: string = commit;
		if (approvals.includes(current)) return true;
		commit = beforeMergingMain(base, current, run);
	}
	return false;
}

const isSensitive = (path: string) =>
	TEST_FILE.test(path) ||
	path === "package.json" ||
	path === ".github/workflows/ci.yml" ||
	GUARD_FILES.some((pattern) => pattern.test(path));

const isSameKind = (from: string, to: string) =>
	TEST_FILE.test(from) &&
	TEST_FILE.test(to) &&
	/^(src|tools)\//.exec(from)?.[1] === /^(src|tools)\//.exec(to)?.[1];

function main(args: string[]): void {
	const checkApproval = args[0] === "--is-approved";
	const [base, head, ...approvals] = checkApproval ? args.slice(1) : args;
	if (!base || !head) {
		throw new Error(
			"Usage: guard.ts [--is-approved] <base> <head> [approved commit...]",
		);
	}
	if (checkApproval) {
		process.exitCode = isApproved(base, head, approvals) ? 0 : 2;
		return;
	}
	const findings = findWeakening(readChanges(base, head));
	if (findings.length === 0) {
		console.log("テストを弱める変更はありません。");
		return;
	}
	console.log("テストを弱める可能性がある変更:");
	for (const finding of findings) console.log(`- ${finding}`);
	// Distinct from 1, which Node uses when the guard itself fails.
	process.exitCode = 2;
}

if (import.meta.main) main(process.argv.slice(2));
