import { describe, expect, it } from "vitest";
import { findWeakening } from "./guard";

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
