import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { answerCredential, createJwt, isReusable } from "./token";

const NOW = Date.parse("2027-01-01T00:00:00Z");

describe("createJwt", () => {
	it("signs a token that lasts less than ten minutes", () => {
		const { privateKey, publicKey } = generateKeyPairSync("rsa", {
			modulusLength: 2048,
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		});
		const [header, payload, signature] = createJwt(privateKey, NOW).split(".");
		const verifier = createVerify("RSA-SHA256").update(`${header}.${payload}`);
		expect(verifier.verify(publicKey, signature, "base64url")).toBe(true);
		const { iat, exp } = JSON.parse(
			Buffer.from(payload, "base64url").toString(),
		);
		expect(exp - iat).toBeLessThanOrEqual(600);
	});
});

describe("isReusable", () => {
	const token = (expires_at: string) => ({ token: "t", expires_at });

	it("keeps a token only while enough time remains", () => {
		expect(isReusable(token("2027-01-01T00:30:00Z"), NOW)).toBe(true);
		expect(isReusable(token("2027-01-01T00:05:00Z"), NOW)).toBe(false);
	});

	it.each([null, {}, { token: "t" }, token("invalid")])(
		"rejects a broken cache: %j",
		(value) => {
			expect(isReusable(value, NOW)).toBe(false);
		},
	);
});

describe("answerCredential", () => {
	const github = "protocol=https\nhost=github.com\n";

	it("answers requests for GitHub", async () => {
		expect(await answerCredential("get", github, async () => "t")).toBe(
			"username=x-access-token\npassword=t\n",
		);
	});

	it.each([
		["get", "protocol=https\nhost=example.com\n"],
		["get", "protocol=http\nhost=github.com\n"],
		["store", github],
		["erase", github],
	])("does not reveal the token for %s %j", async (operation, request) => {
		const token = vi.fn(async () => "t");
		expect(await answerCredential(operation, request, token)).toBe("");
		expect(token).not.toHaveBeenCalled();
	});
});
