import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { countTableRows, findWeakening, isApproved } from "./guard";

const path = "src/a.test.ts";
const two = `it("a", () => { expect(1).toBe(1); });
it.each([1])("b", () => { expect(2).toBe(2); });`;
const one = `it("a", () => { expect(1).toBe(1); });`;

describe("findWeakening", () => {
	it("accepts added tests and ordinary source changes", () => {
		expect(
			findWeakening([
				{ path, before: one, after: two },
				{ path: "src/new.test.ts", after: two },
				{ path: "src/a.ts", before: "a", after: "b" },
				{ path: "src/b.ts", before: "a" },
			]),
		).toEqual([]);
	});

	it("reports a deleted test file", () => {
		expect(findWeakening([{ path, before: one }])).toEqual([
			`${path}: テストファイルを削除`,
		]);
	});

	it("reports fewer tests and assertions", () => {
		expect(findWeakening([{ path, before: two, after: one }])).toEqual([
			`${path}: テストが2件から1件に減少`,
			`${path}: 検証（expect）が2件から1件に減少`,
		]);
	});

	it("does not let another file's tests hide a reduction", () => {
		const findings = findWeakening([
			{ path, before: two, after: one },
			{ path: "src/b.test.ts", after: two },
		]);
		expect(findings).toHaveLength(2);
	});

	it.each([
		["line", two.replace(/^/gm, "// ")],
		["block", `/*\n${two}\n*/`],
	])("reports tests disabled with %s comments", (_kind, after) => {
		expect(findWeakening([{ path, before: two, after }])).toHaveLength(2);
	});

	it.each([
		"it.skip",
		"it.only",
		"describe.skip",
		"it.skipIf(true)",
		"it.concurrent.skip",
		"test.todo",
		"it.fails",
	])("reports %s", (call) => {
		const after = `${one}\n${call}("b", () => {});`;
		expect(findWeakening([{ path, before: one, after }])).toContain(
			`${path}: 実行されないテスト（skip、onlyなど）を追加`,
		);
	});

	it("reports tests disabled through options", () => {
		const before = 'describe("a", () => {});';
		const change = (after: string) => findWeakening([{ path, before, after }]);
		expect(change('describe("a", { skip: true }, () => {});')).toHaveLength(1);
		expect(change('describe("a", { skip: false }, () => {});')).toEqual([]);
	});

	it("reports removed table rows", () => {
		const table = (rows: string) =>
			`it.each([${rows}])("x", (v) => { expect(v).toBe(1); });`;
		expect(
			findWeakening([{ path, before: table("1, 2"), after: table("1") }]),
		).toEqual([`${path}: 表形式テストの行が2件から1件に減少`]);
	});

	it("reports code excluded from coverage", () => {
		const after = "/* istanbul ignore next */\nexport const a = 1;";
		expect(findWeakening([{ path: "src/a.ts", before: "", after }])).toEqual([
			"src/a.ts: カバレッジの除外指定を追加",
		]);
	});

	it.each([
		"vitest.config.mts",
		"vitest.eval.config.mts",
		"tools/test-guard/guard.ts",
		".github/workflows/test-guard.yml",
	])("reports changes to %s", (file) => {
		expect(
			findWeakening([{ path: file, before: "a", after: "b" }]),
		).toHaveLength(1);
	});

	it("accepts action updates in the guard workflow", () => {
		const workflow = (version: string) =>
			`      - uses: actions/checkout@${version}\n`;
		expect(
			findWeakening([
				{
					path: ".github/workflows/test-guard.yml",
					before: workflow("v7"),
					after: workflow("v8"),
				},
			]),
		).toEqual([]);
	});

	it("reports npm script changes but not dependency updates", () => {
		const json = (test: string, openai: string) =>
			JSON.stringify({ scripts: { test }, dependencies: { openai } });
		const change = (after: string) =>
			findWeakening([
				{ path: "package.json", before: json("vitest", "1"), after },
			]);
		expect(change(json("vitest", "2"))).toEqual([]);
		expect(change(json("true", "1"))).toHaveLength(1);
	});

	it("reports CI changes but not action updates", () => {
		const ci = (version: string, run: string) =>
			`      - uses: actions/checkout@${version}\n      - run: ${run}\n`;
		const change = (after: string) =>
			findWeakening([
				{
					path: ".github/workflows/ci.yml",
					before: ci("v7", "npm test"),
					after,
				},
			]);
		expect(change(ci("v8", "npm test"))).toEqual([]);
		expect(change(ci("v7", "true"))).toHaveLength(1);
	});
});

describe("countTableRows", () => {
	it.each([
		["it.each([])", 0],
		["it.each([1, 2, 3])", 3],
		["it.each([1, 2,])", 2],
		["it.each([[1, 2], { a: [3, 4] }, f(5, 6)])", 3],
		[`it.each(['a,]', "b\\",", \`c,\`])`, 3],
		["it.each([\n1, // one, two]\n2,\n])", 2],
		["it.each([1])('a'); it.for([2, 3])('b')", 3],
		["it.each(table)", 0],
	])("counts %s", (source, expected) => {
		expect(countTableRows(source)).toBe(expected);
	});
});

describe("isApproved", () => {
	let directory: string;
	const run = (...args: string[]) => {
		const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
		const result = spawnSync("git", ["-C", directory, ...identity, ...args], {
			encoding: "utf8",
		});
		if (result.status !== 0) throw new Error(result.stderr);
		return result.stdout;
	};
	const commit = (file: string, content: string) => {
		writeFileSync(join(directory, file), content);
		run("add", "-A");
		run("commit", "-qm", file);
		return run("rev-parse", "HEAD").trim();
	};
	const lines = (...changed: string[]) =>
		[...changed, ..."abcdefghij"].join("\n");
	const mergeMain = () => {
		run("merge", "-q", "--no-edit", "main");
		return run("rev-parse", "HEAD").trim();
	};
	let approved: string;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "test-guard-"));
		run("init", "-q", "-b", "main");
		commit("a.txt", `${lines()}\nlast`);
		run("checkout", "-q", "-b", "feature");
		approved = commit("a.txt", lines());
		run("checkout", "-q", "main");
	});
	afterEach(() => rmSync(directory, { recursive: true, force: true }));

	it("accepts the approved commit, also by a short name", () => {
		expect(isApproved("main", approved, [approved], run)).toBe(true);
		expect(isApproved("main", approved, [approved.slice(0, 7)], run)).toBe(
			true,
		);
		expect(isApproved("main", approved, [], run)).toBe(false);
	});

	it("carries over when only main was merged, more than once", () => {
		// main also changes the file with the approved change.
		commit("a.txt", `${lines("new first line")}\nlast`);
		run("checkout", "-q", "feature");
		mergeMain();
		run("checkout", "-q", "main");
		commit("b.txt", "other");
		run("checkout", "-q", "feature");
		expect(isApproved("main", mergeMain(), [approved], run)).toBe(true);
	});

	it("does not cover a later commit", () => {
		run("checkout", "-q", "feature");
		const head = commit("c.txt", "more");
		expect(isApproved("main", head, [approved], run)).toBe(false);
	});

	it("does not cover a change hidden in a merge commit", () => {
		commit("b.txt", "other");
		run("checkout", "-q", "feature");
		mergeMain();
		writeFileSync(join(directory, "b.txt"), "weakened");
		run("commit", "-qa", "--amend", "--no-edit");
		const head = run("rev-parse", "HEAD").trim();
		expect(isApproved("main", head, [approved], run)).toBe(false);
	});

	it("does not cover the same change made elsewhere", () => {
		run("checkout", "-q", "feature");
		const first = commit("c.txt", "x\n".repeat(20));
		commit("c.txt", "x\n".repeat(30));
		const head = commit("c.txt", "x\n".repeat(20));
		expect(isApproved("main", head, [first], run)).toBe(false);
	});

	it("does not cover a merge of another branch", () => {
		run("checkout", "-q", "-b", "other");
		commit("b.txt", "other");
		run("checkout", "-q", "feature");
		run("merge", "-q", "--no-edit", "other");
		const head = run("rev-parse", "HEAD").trim();
		expect(isApproved("main", head, [approved], run)).toBe(false);
	});

	it("does not cover resolved conflicts", () => {
		commit("a.txt", `${lines()}\nchanged`);
		run("checkout", "-q", "feature");
		expect(mergeMain).toThrow();
		const head = commit("a.txt", lines());
		expect(isApproved("main", head, [approved], run)).toBe(false);
	});

	it("ignores tags named like a commit and commits outside the branch", () => {
		const onMain = commit("b.txt", "other");
		run("tag", "abcdef1", approved);
		expect(isApproved("main", approved, ["abcdef1", onMain], run)).toBe(false);
	});
});
