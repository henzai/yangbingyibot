import { describe, expect, it, vi } from "vitest";
import {
	guardedDeploy,
	parseActiveVersion,
	probe,
	type Steps,
	VERSION_HEADER,
	waitUntilHealthy,
} from "./deploy";

const URL = "https://worker.example/";

function fakeWorker(
	options: {
		deploySucceeds?: boolean;
		activates?: boolean;
		rollbackWorks?: boolean;
		healthy?: (version?: string) => boolean;
	} = {},
) {
	let active = "old";
	const steps = {
		activeVersion: vi.fn(() => active),
		deploy: vi.fn(() => {
			if (options.activates ?? true) active = "new";
			return options.deploySucceeds ?? true;
		}),
		rollback: vi.fn((version: string) => {
			if (options.rollbackWorks ?? true) active = version;
		}),
		isHealthy: vi.fn(async (version?: string) =>
			options.healthy ? options.healthy(version) : true,
		),
		log: vi.fn(),
	} satisfies Steps;
	return { steps, active: () => active };
}

describe("guardedDeploy", () => {
	it("keeps a healthy new version", async () => {
		const { steps, active } = fakeWorker();
		await expect(guardedDeploy(steps)).resolves.toBe("deployed");
		expect(steps.isHealthy).toHaveBeenCalledWith("new");
		expect(steps.rollback).not.toHaveBeenCalled();
		expect(active()).toBe("new");
	});

	it("restores the previous version when the new one is unhealthy", async () => {
		const { steps, active } = fakeWorker({ healthy: (v) => v !== "new" });
		await expect(guardedDeploy(steps)).resolves.toBe("rolled-back");
		expect(active()).toBe("old");
	});

	it("rolls back when the deploy fails after activating the version", async () => {
		const { steps, active } = fakeWorker({ deploySucceeds: false });
		await expect(guardedDeploy(steps)).resolves.toBe("rolled-back");
		expect(active()).toBe("old");
	});

	it("does not roll back when nothing was activated", async () => {
		const { steps } = fakeWorker({ deploySucceeds: false, activates: false });
		await expect(guardedDeploy(steps)).resolves.toBe("not-deployed");
		expect(steps.rollback).not.toHaveBeenCalled();
	});

	it("rolls back when the new version cannot be identified", async () => {
		const { steps, active } = fakeWorker();
		steps.activeVersion
			.mockImplementationOnce(() => "old")
			.mockImplementationOnce(() => {
				throw new Error("unavailable");
			});
		await expect(guardedDeploy(steps)).resolves.toBe("rolled-back");
		expect(active()).toBe("old");
	});

	it("does not deploy when the version to restore is unknown", async () => {
		const { steps } = fakeWorker();
		steps.activeVersion.mockImplementation(() => {
			throw new Error("unavailable");
		});
		await expect(guardedDeploy(steps)).rejects.toThrow("unavailable");
		expect(steps.deploy).not.toHaveBeenCalled();
	});

	it("reports a rollback that had no effect", async () => {
		const { steps } = fakeWorker({
			healthy: () => false,
			rollbackWorks: false,
		});
		await expect(guardedDeploy(steps)).rejects.toThrow("Rollback failed");
	});

	it("reports when the restored version is unhealthy", async () => {
		const { steps } = fakeWorker({ healthy: () => false });
		await expect(guardedDeploy(steps)).rejects.toThrow("unhealthy too");
	});
});

describe("parseActiveVersion", () => {
	it("reads the single active version", () => {
		const json = '{"versions":[{"version_id":"a","percentage":100}]}';
		expect(parseActiveVersion(json)).toBe("a");
	});

	it.each([
		'{"versions":[]}',
		"{}",
		'{"versions":[{"version_id":"a","percentage":90},{"version_id":"b","percentage":10}]}',
	])("rejects %s", (json) => {
		expect(() => parseActiveVersion(json)).toThrow("exactly one version");
	});
});

describe("probe", () => {
	const fetcher = (getStatus: number, postStatus: number, version?: string) =>
		vi.fn<typeof fetch>(async (_url, init) =>
			init?.method === "POST"
				? new Response(null, { status: postStatus })
				: new Response(null, {
						status: getStatus,
						headers: version ? { [VERSION_HEADER]: version } : {},
					}),
		);

	it("accepts the expected version", async () => {
		expect(await probe(URL, "new", fetcher(200, 401, "new"))).toBeUndefined();
	});

	it("does not mistake the old version for the new one", async () => {
		expect(await probe(URL, "new", fetcher(200, 401, "old"))).toContain("old");
		expect(await probe(URL, "new", fetcher(200, 401))).toContain("unknown");
	});

	it("accepts any version after a rollback", async () => {
		expect(await probe(URL, undefined, fetcher(200, 401))).toBeUndefined();
	});

	it("rejects error statuses and accepted forged signatures", async () => {
		expect(await probe(URL, "new", fetcher(500, 401, "new"))).toContain("500");
		expect(await probe(URL, "new", fetcher(200, 200, "new"))).toContain("200");
	});

	it("reports network errors", async () => {
		const failing = vi.fn<typeof fetch>().mockRejectedValue(new Error("down"));
		expect(await probe(URL, "new", failing)).toContain("down");
	});
});

describe("waitUntilHealthy", () => {
	const options = { attempts: 5, required: 2, intervalMs: 0 };

	it("requires consecutive successes", async () => {
		const check = vi
			.fn<() => Promise<string | undefined>>()
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce("old version")
			.mockResolvedValue(undefined);
		expect(await waitUntilHealthy(check, () => {}, options)).toBe(true);
		expect(check).toHaveBeenCalledTimes(4);
	});

	it("gives up after the last attempt", async () => {
		const check = vi.fn(async () => "broken");
		expect(await waitUntilHealthy(check, () => {}, options)).toBe(false);
		expect(check).toHaveBeenCalledTimes(5);
	});
});
