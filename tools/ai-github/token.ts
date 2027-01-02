// Prints a short-lived GitHub App token so that AI agents act as
// yangbingyibot-ai[bot] instead of the repository owner.
// Usage: token.ts            print the token
//        token.ts credential answer a Git credential request
import { createSign } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const APP_ID = "6507727";
const REPOSITORY = "henzai/yangbingyibot";
const DIRECTORY = join(homedir(), ".config", "yangbingyibot-ai");
const CACHE = join(DIRECTORY, "token.json");
const MINIMUM_LIFETIME_MS = 10 * 60 * 1000;

type Token = { token: string; expires_at: string };

export function createJwt(privateKey: string, now: number): string {
	const encode = (value: object) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const seconds = Math.floor(now / 1000);
	// GitHub allows ten minutes at most; the start allows for clock drift.
	const payload = { iat: seconds - 60, exp: seconds + 540, iss: APP_ID };
	const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode(payload)}`;
	const signature = createSign("RSA-SHA256")
		.update(unsigned)
		.sign(privateKey, "base64url");
	return `${unsigned}.${signature}`;
}

export function isReusable(value: unknown, now: number): value is Token {
	const token = value as Partial<Token> | null;
	return (
		typeof token?.token === "string" &&
		typeof token.expires_at === "string" &&
		Date.parse(token.expires_at) - now > MINIMUM_LIFETIME_MS
	);
}

/** Answers only for this repository's host; empty output means "no answer". */
export function answerCredential(
	operation: string | undefined,
	request: string,
	token: () => Promise<string>,
): Promise<string> {
	const lines = request.split("\n");
	if (
		operation !== "get" ||
		!lines.includes("protocol=https") ||
		!lines.includes("host=github.com")
	) {
		return Promise.resolve("");
	}
	return token().then(
		(value) => `username=x-access-token\npassword=${value}\n`,
	);
}

async function request<T>(path: string, jwt: string, method = "GET") {
	const response = await fetch(`https://api.github.com${path}`, {
		method,
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${jwt}`,
		},
		signal: AbortSignal.timeout(15_000),
	});
	if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
	return (await response.json()) as T;
}

async function getToken(): Promise<string> {
	try {
		const cached: unknown = JSON.parse(readFileSync(CACHE, "utf8"));
		if (isReusable(cached, Date.now())) return cached.token;
	} catch {
		// Missing or unreadable cache: issue a new token.
	}
	const jwt = createJwt(
		readFileSync(join(DIRECTORY, "app.pem"), "utf8"),
		Date.now(),
	);
	const { id } = await request<{ id: number }>(
		`/repos/${REPOSITORY}/installation`,
		jwt,
	);
	const { token, expires_at } = await request<Token>(
		`/app/installations/${id}/access_tokens`,
		jwt,
		"POST",
	);
	mkdirSync(DIRECTORY, { recursive: true, mode: 0o700 });
	const temporary = `${CACHE}.${process.pid}`;
	writeFileSync(temporary, JSON.stringify({ token, expires_at }), {
		mode: 0o600,
	});
	renameSync(temporary, CACHE);
	return token;
}

if (import.meta.main) {
	const [mode, operation] = process.argv.slice(2);
	process.stdout.write(
		mode === "credential"
			? await answerCredential(operation, readFileSync(0, "utf8"), getToken)
			: await getToken(),
	);
}
