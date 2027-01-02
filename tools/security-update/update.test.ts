import { describe, expect, it } from "vitest";
import {
	type Finding,
	formatFindings,
	isImprovement,
	listFindings,
	parseAudit,
} from "./update";

const finding = (name: string, node: string, id: string): Finding => ({
	name,
	node,
	url: `https://github.com/advisories/${id}`,
	severity: "high",
});

describe("security update", () => {
	it("rejects an audit error instead of treating it as no findings", () => {
		expect(() => parseAudit('{"error":{"code":"ENOTFOUND"}}')).toThrow();
		expect(() => parseAudit("{}")).toThrow();
	});

	it("lists advisories per location and ignores affected parents", () => {
		const url = "https://github.com/advisories/GHSA-1";
		const report = parseAudit(
			JSON.stringify({
				vulnerabilities: {
					ws: {
						name: "ws",
						nodes: ["node_modules/ws", "node_modules/a/node_modules/ws"],
						via: [{ url, severity: "high" }],
					},
					a: { name: "a", nodes: ["node_modules/a"], via: ["ws"] },
				},
			}),
		);
		expect(listFindings(report)).toEqual([
			finding("ws", "node_modules/ws", "GHSA-1"),
			finding("ws", "node_modules/a/node_modules/ws", "GHSA-1"),
		]);
	});

	it("accepts a partial fix", () => {
		const nested = finding("ws", "node_modules/a/node_modules/ws", "GHSA-1");
		const before = [finding("ws", "node_modules/ws", "GHSA-1"), nested];
		expect(isImprovement(before, [nested])).toBe(true);
		expect(isImprovement(before, [])).toBe(true);
	});

	it("rejects no progress and newly introduced advisories", () => {
		const before = [
			finding("ws", "node_modules/ws", "GHSA-1"),
			finding("vite", "node_modules/vite", "GHSA-2"),
		];
		expect(isImprovement(before, before)).toBe(false);
		expect(
			isImprovement(before, [finding("ws", "node_modules/ws", "GHSA-3")]),
		).toBe(false);
	});

	it("puts package names in code spans so they never mention users", () => {
		expect(
			formatFindings([finding("@a/b", "node_modules/@a/b", "GHSA-1")]),
		).toBe(
			"- `@a/b` (high, `node_modules/@a/b`): https://github.com/advisories/GHSA-1",
		);
	});
});
