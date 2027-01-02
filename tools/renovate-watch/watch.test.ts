import { describe, expect, it } from "vitest";
import {
	type Check,
	findStalled,
	type PullRequest,
	planIssue,
	type Stalled,
} from "./watch";

const now = Date.parse("2027-01-10T00:00:00Z");
const hoursAgo = (hours: number) =>
	new Date(now - hours * 60 * 60 * 1000).toISOString();

const check = (name: string, conclusion: string, hours: number): Check => ({
	name,
	conclusion,
	startedAt: hoursAgo(hours),
	completedAt: hoursAgo(hours),
});

const pull = (overrides: Partial<PullRequest> = {}): PullRequest => ({
	number: 1,
	title: "update a",
	body: "🚦 **Automerge**: Enabled.",
	createdAt: hoursAgo(10),
	statusCheckRollup: [check("test", "SUCCESS", 9)],
	...overrides,
});

const manual = "🚦 **Automerge**: Disabled by config.";
const stalled = (number: number): Stalled => ({
	number,
	title: "update",
	reason: "reason",
});

describe("findStalled", () => {
	it("reports failed checks, including for manually merged updates", () => {
		const statusCheckRollup = [
			check("test", "FAILURE", 3),
			check("lint", "SUCCESS", 3),
			check("deploy", "SKIPPED", 3),
			{ context: "test-guard", state: "FAILURE", startedAt: hoursAgo(3) },
		];
		const found = findStalled([pull({ body: manual, statusCheckRollup })], now);
		expect(found).toHaveLength(1);
		expect(found[0].reason).toContain("test, test-guard");
	});

	it("waits for the auto-fix before reporting a recent failure", () => {
		const statusCheckRollup = [check("test", "FAILURE", 1)];
		expect(findStalled([pull({ statusCheckRollup })], now)).toEqual([]);
	});

	it("uses only the latest run of each check", () => {
		const passed = check("test", "SUCCESS", 3);
		const failed = check("test", "FAILURE", 5);
		for (const statusCheckRollup of [
			[passed, failed],
			[failed, passed],
		]) {
			expect(findStalled([pull({ statusCheckRollup })], now)).toEqual([]);
		}
	});

	it("reports automerge updates that stay open for three days", () => {
		const open = (hours: number, body?: string) =>
			findStalled(
				[pull({ createdAt: hoursAgo(hours), ...(body && { body }) })],
				now,
			);
		expect(open(71)).toEqual([]);
		expect(open(73)[0].reason).toContain("3日");
		expect(open(73, manual)).toEqual([]);
	});

	it("reports automerge updates whose checks never ran", () => {
		const waiting = pull({ createdAt: hoursAgo(80), statusCheckRollup: [] });
		expect(findStalled([waiting], now)).toHaveLength(1);
	});
});

describe("planIssue", () => {
	it("does nothing or closes the Issue when nothing is stalled", () => {
		expect(planIssue(undefined, [], "url")).toEqual({ action: "none" });
		expect(planIssue({ number: 9, body: "" }, [], "url")).toEqual({
			action: "close",
		});
	});

	it("creates an Issue that lists the pull requests and the run", () => {
		const plan = planIssue(undefined, [stalled(5)], "https://run");
		expect(plan).toMatchObject({ action: "create", added: [stalled(5)] });
		expect(plan).toHaveProperty("body", expect.stringContaining("- #5 update"));
		expect(plan).toHaveProperty("body", expect.stringContaining("https://run"));
	});

	it("announces only pull requests that the Issue does not list yet", () => {
		const first = planIssue(undefined, [stalled(56)], "url");
		if (first.action !== "create") throw new Error("expected create");
		const issue = { number: 9, body: first.body };
		expect(planIssue(issue, [stalled(56)], "url")).toMatchObject({
			action: "update",
			added: [],
		});
		expect(planIssue(issue, [stalled(5), stalled(56)], "url")).toMatchObject({
			action: "update",
			added: [stalled(5)],
		});
	});
});
