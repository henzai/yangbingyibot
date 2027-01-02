// Deploys the Worker, checks that the new version serves requests, and rolls
// back to the previously active version when it does not.
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

export const VERSION_HEADER = "X-Worker-Version";

export type Steps = {
	/** Version that currently serves all production traffic. */
	activeVersion: () => string | Promise<string>;
	/** Returns false when the deploy command fails. */
	deploy: () => boolean;
	rollback: (version: string) => void;
	/** Without a version, accepts a response from any version. */
	isHealthy: (version?: string) => Promise<boolean>;
	log: (message: string) => void;
};

export type Outcome = "deployed" | "not-deployed" | "rolled-back";

export function parseActiveVersion(json: string): string {
	const versions = JSON.parse(json).versions;
	if (
		!Array.isArray(versions) ||
		versions.length !== 1 ||
		versions[0].percentage !== 100 ||
		typeof versions[0].version_id !== "string"
	) {
		throw new Error("Expected exactly one version serving all traffic");
	}
	return versions[0].version_id;
}

/** Throws when production is left in a state that needs a human. */
export async function guardedDeploy(steps: Steps): Promise<Outcome> {
	const previous = await steps.activeVersion();
	steps.log(`Previous version: ${previous}`);

	const deployed = steps.deploy();
	// A failed deploy can still have activated the new version, for example when
	// updating triggers fails after the upload.
	let current: string | undefined;
	try {
		current = await steps.activeVersion();
	} catch (error) {
		// The new version cannot be verified, so restore the known one.
		steps.log(`Could not identify the active version: ${error}`);
	}
	if (current === previous) {
		steps.log("The deploy did not activate a new version");
		return "not-deployed";
	}
	steps.log(`New version: ${current ?? "unknown"}`);

	if (deployed && current && (await steps.isHealthy(current)))
		return "deployed";

	steps.log(`Rolling back to ${previous}`);
	steps.rollback(previous);
	// The rollback command can exit 0 without rolling back.
	const restored = await steps.activeVersion();
	if (restored !== previous) {
		throw new Error(`Rollback failed: ${restored} is still active`);
	}
	if (!(await steps.isHealthy())) {
		throw new Error(`Rolled back to ${previous}, but it is unhealthy too`);
	}
	return "rolled-back";
}

/** Returns the reason the Worker is unhealthy, or undefined when it is fine. */
export async function probe(
	url: string,
	version: string | undefined,
	fetcher: typeof fetch = fetch,
): Promise<string | undefined> {
	try {
		const root = await fetcher(url, { signal: AbortSignal.timeout(10_000) });
		if (root.status !== 200) return `GET returned ${root.status}`;
		const served = root.headers.get(VERSION_HEADER);
		if (version && served !== version) {
			return `GET was served by version ${served ?? "unknown"}`;
		}
		// Exercises signature verification without starting a Workflow.
		const forged = await fetcher(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Signature-Ed25519": "00".repeat(64),
				"X-Signature-Timestamp": "0",
			},
			body: JSON.stringify({ type: 1 }),
			signal: AbortSignal.timeout(10_000),
		});
		if (forged.status !== 401) {
			return `POST with a forged signature returned ${forged.status}`;
		}
	} catch (error) {
		return `Request failed: ${error}`;
	}
}

/** Waits for propagation, then requires consecutive successful probes. */
export async function waitUntilHealthy(
	check: () => Promise<string | undefined>,
	log: (message: string) => void,
	{ attempts = 20, required = 3, intervalMs = 3_000 } = {},
): Promise<boolean> {
	let passed = 0;
	for (let i = 1; i <= attempts; i++) {
		const problem = await check();
		log(`Probe ${i}/${attempts}: ${problem ?? "ok"}`);
		passed = problem ? 0 : passed + 1;
		if (passed === required) return true;
		if (i < attempts) await sleep(intervalMs);
	}
	return false;
}

async function activeVersion(): Promise<string> {
	for (let attempt = 1; attempt <= 3; attempt++) {
		if (attempt > 1) await sleep(3_000);
		const result = spawnSync(
			"npx",
			["wrangler", "deployments", "status", "--json"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
		);
		if (result.status === 0) return parseActiveVersion(result.stdout);
	}
	throw new Error("Could not read active version");
}

function run(command: string, args: string[]): boolean {
	return spawnSync(command, args, { stdio: "inherit" }).status === 0;
}

async function main(): Promise<void> {
	const url = process.env.WORKER_URL;
	if (!url) throw new Error("WORKER_URL is required");
	const log = (message: string) => console.log(`[deploy-guard] ${message}`);

	const outcome = await guardedDeploy({
		activeVersion,
		deploy: () => run("npm", ["run", "deploy"]),
		rollback: (version) => {
			run("npx", [
				"wrangler",
				"rollback",
				version,
				"--yes",
				"--message",
				"Automatic rollback: post-deploy check failed",
			]);
		},
		isHealthy: (version) => waitUntilHealthy(() => probe(url, version), log),
		log,
	});
	log(`Outcome: ${outcome}`);
	if (outcome !== "deployed") {
		console.log(`::error::Production was not updated (${outcome})`);
		process.exitCode = 1;
	}
}

if (import.meta.main) await main();
