// Runs directly on Node (type stripping) without `npm ci`, so no dependency
// code executes in the job that prepares the update.
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	copyFileSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

type Advisory = { url: string; severity: string };

export type AuditReport = {
	vulnerabilities: Record<
		string,
		{ name: string; nodes: string[]; via: (string | Advisory)[] }
	>;
};

export type Finding = {
	name: string;
	node: string;
	url: string;
	severity: string;
};

export function parseAudit(json: string): AuditReport {
	const report = JSON.parse(json);
	// A registry failure also exits 1, so check the shape, not the exit code.
	if (report.error || typeof report.vulnerabilities !== "object") {
		throw new Error(`npm audit failed: ${json.slice(0, 500)}`);
	}
	return report;
}

/** One entry per advisory and install location, ignoring affected parents. */
export function listFindings(report: AuditReport): Finding[] {
	return Object.values(report.vulnerabilities).flatMap(({ name, nodes, via }) =>
		via
			.filter((entry): entry is Advisory => typeof entry !== "string")
			.flatMap(({ url, severity }) =>
				nodes.map((node) => ({ name, node, url, severity })),
			),
	);
}

/** True when findings decrease and the update introduces no new advisory. */
export function isImprovement(before: Finding[], after: Finding[]): boolean {
	const known = new Set(before.map(({ name, url }) => `${name} ${url}`));
	return (
		after.length < before.length &&
		after.every(({ name, url }) => known.has(`${name} ${url}`))
	);
}

export function formatFindings(findings: Finding[]): string {
	if (findings.length === 0) return "なし";
	return findings
		.map(
			({ name, node, url, severity }) =>
				`- \`${name}\` (${severity}, \`${node}\`): ${url}`,
		)
		.sort()
		.join("\n");
}

function audit(): Finding[] {
	const result = spawnSync("npm", ["audit", "--package-lock-only", "--json"], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.error) throw result.error;
	return listFindings(parseAudit(result.stdout));
}

function main() {
	const outputDir = process.argv[2];
	if (!outputDir) throw new Error("Usage: update.ts <output-dir>");

	const before = audit();
	let after = before;
	let changed = false;

	if (before.length > 0) {
		const backup = join(outputDir, "package-lock.before.json");
		copyFileSync("package-lock.json", backup);
		const names = [...new Set(before.map(({ name }) => name))];
		const update = spawnSync(
			"npm",
			["update", ...names, "--package-lock-only", "--ignore-scripts"],
			{ stdio: "inherit" },
		);
		if (update.error) throw update.error;
		if (update.status !== 0) {
			throw new Error(`npm update exited with ${update.status}`);
		}

		const candidate = audit();
		if (isImprovement(before, candidate)) {
			after = candidate;
			changed = true;
		} else {
			writeFileSync("package-lock.json", readFileSync(backup));
		}
	}

	writeFileSync(
		join(outputDir, "pr.md"),
		`\`npm audit\` が検出した脆弱性を、\`package.json\` の範囲内で更新します。\n\n## 更新前\n${formatFindings(before)}\n\n## 更新後に残るもの\n${formatFindings(after)}\n`,
	);
	writeFileSync(join(outputDir, "remaining.md"), `${formatFindings(after)}\n`);

	const outputs = `changed=${changed}\nremaining=${after.length}\n`;
	console.log(`before=${before.length}\n${outputs}`);
	if (process.env.GITHUB_OUTPUT) {
		appendFileSync(process.env.GITHUB_OUTPUT, outputs);
	}
}

if (import.meta.main) main();
