/**
 * Checkpoint preflight (2026-12-20): exact payload size and free-space checks
 * run after collection and before the password prompt. Synthetic records and
 * fakes only; no real host, KDF, or filesystem write.
 */
import { describe, expect, test } from "bun:test";
import { serializeCheckpointPayload } from "../../../src/core/sessions/index.ts";
import {
	CheckpointPreflightError,
	measureSerializedPayloadBytes,
	runCheckpointFlow,
	runCheckpointPreflight,
	worstCaseArtifactBytes,
	type CheckpointFlowInput,
} from "../../../src/tui/orchestration/index.ts";
import { reportCheckpointFailure } from "../../../src/tui/wiring/reports.ts";
import {
	assistantMessage,
	createEventLog,
	createFakeCryptoFactory,
	createFakeSessionPort,
	sessionRecord,
	TEST_COLLECTION_POLICY,
	TEST_CRYPTO_POLICY,
	userMessage,
} from "./test-support.ts";

const sessions = [
	sessionRecord("ses_a", [userMessage("msg_1"), assistantMessage("msg_2")]),
	sessionRecord("ses_b", [userMessage("msg_3")]),
];
const payload = { sessions };
const exactBytes = serializeCheckpointPayload(payload).byteLength;

function flowInput(preflight: CheckpointFlowInput["preflight"]) {
	const events = createEventLog();
	const crypto = createFakeCryptoFactory({}, events);
	const input: CheckpointFlowInput = {
		projectID: "proj_test",
		projectDirectory: "C:/work/project",
		policy: TEST_COLLECTION_POLICY,
		cryptoFactory: crypto.factory,
		cryptoPolicy: TEST_CRYPTO_POLICY,
		resolveCheckpointOutputPath: async () => {
			events.record("resolve-path");
			return "C:/work/project/.sessionport/checkpoint-test.sessionport";
		},
		writeEncryptedArtifact: async (_path, source) => {
			events.record("write");
			let bytes = 0;
			for await (const chunk of source) bytes += chunk.byteLength;
			return bytes;
		},
		requestPassword: async () => {
			events.record("password");
			return new Uint8Array([1, 2, 3]);
		},
		...(preflight !== undefined ? { preflight } : {}),
	};
	return { input, events, port: createFakeSessionPort(sessions, events) };
}

describe("runCheckpointPreflight", () => {
	test("measures the exact serialized payload and counts sessions and messages", async () => {
		expect(await measureSerializedPayloadBytes(payload)).toBe(exactBytes);
		const facts = await runCheckpointPreflight({
			payload,
			limits: { maxDecompressedBytes: exactBytes, maxArtifactBytes: 10_000_000, frameBytes: 65_536 },
			outputDirectory: "/tmp",
			freeBytes: async () => 1_000_000_000,
		});
		expect(facts).toEqual({
			sessionCount: 2,
			messageCount: 3,
			payloadBytes: exactBytes,
			maxPayloadBytes: exactBytes,
			worstCaseArtifactBytes: worstCaseArtifactBytes(exactBytes, 65_536),
			freeBytes: 1_000_000_000,
		});
	});

	test("a payload one byte over the cap fails as payload-too-large without probing disk", async () => {
		let probed = false;
		const error = await runCheckpointPreflight({
			payload,
			limits: { maxDecompressedBytes: exactBytes - 1, maxArtifactBytes: 10_000_000, frameBytes: 65_536 },
			outputDirectory: "/tmp",
			freeBytes: async () => {
				probed = true;
				return 0;
			},
		}).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(CheckpointPreflightError);
		expect((error as CheckpointPreflightError).code).toBe("payload-too-large");
		expect(probed).toBe(false);
	});

	test("free space below the worst case fails; an unknown free space skips the check", async () => {
		const limits = { maxDecompressedBytes: 10_000_000, maxArtifactBytes: 10_000_000, frameBytes: 65_536 };
		const worst = worstCaseArtifactBytes(exactBytes, 65_536);
		const error = await runCheckpointPreflight({ payload, limits, outputDirectory: "/x", freeBytes: async () => worst - 1 }).catch(
			(caught: unknown) => caught,
		);
		expect((error as CheckpointPreflightError).code).toBe("insufficient-disk-space");
		const facts = await runCheckpointPreflight({ payload, limits, outputDirectory: "/x", freeBytes: async () => undefined });
		expect(facts.freeBytes).toBeUndefined();
		const thrown = await runCheckpointPreflight({
			payload,
			limits,
			outputDirectory: "/x",
			freeBytes: async () => {
				throw new Error("statfs unsupported");
			},
		});
		expect(thrown.freeBytes).toBeUndefined();
	});

	test("the worst case is never below the payload and is capped at the artifact limit", () => {
		for (const bytes of [0, 1, 65_536, 1_000_000, 512 * 1024 * 1024]) {
			expect(worstCaseArtifactBytes(bytes, 65_536)).toBeGreaterThan(bytes);
		}
	});
});

describe("runCheckpointFlow with a preflight", () => {
	test("a preflight failure stops before the password prompt, path resolution, crypto, and write", async () => {
		const { input, events, port } = flowInput(async (collected) =>
			runCheckpointPreflight({
				payload: collected,
				limits: { maxDecompressedBytes: 10, maxArtifactBytes: 1_000, frameBytes: 65_536 },
				outputDirectory: "/x",
				freeBytes: async () => undefined,
			}),
		);
		await expect(runCheckpointFlow(port, input)).rejects.toBeInstanceOf(CheckpointPreflightError);
		expect(events.events).not.toContain("password");
		expect(events.events).not.toContain("resolve-path");
		expect(events.events).not.toContain("write");
	});

	test("preflight facts are returned with a written outcome", async () => {
		const { input, port } = flowInput(async (collected) =>
			runCheckpointPreflight({
				payload: collected,
				limits: { maxDecompressedBytes: 10_000_000, maxArtifactBytes: 10_000_000, frameBytes: 65_536 },
				outputDirectory: "/x",
				freeBytes: async () => 1_000_000_000,
			}),
		);
		const outcome = await runCheckpointFlow(port, input);
		if (outcome.status !== "written") throw new Error("expected a written outcome");
		expect(outcome.preflight?.payloadBytes).toBe(exactBytes);
		expect(outcome.preflight?.sessionCount).toBe(2);
	});
});

describe("preflight report copy", () => {
	test("names the measured size, the counts, and the limit, and says no password was asked for", () => {
		const facts = {
			sessionCount: 612,
			messageCount: 48_100,
			payloadBytes: 600 * 1024 * 1024,
			maxPayloadBytes: 512 * 1024 * 1024,
			worstCaseArtifactBytes: 560 * 1024 * 1024,
			freeBytes: undefined,
		};
		const size = reportCheckpointFailure(new CheckpointPreflightError("payload-too-large", "raw", facts));
		expect(size.message).toContain("600.0 MiB");
		expect(size.message).toContain("612 sessions, 48100 messages");
		expect(size.message).toContain("512.0 MiB");
		expect(size.message).toContain("no password was asked for");
		expect(size.message).not.toContain("raw");
		const disk = reportCheckpointFailure(
			new CheckpointPreflightError("insufficient-disk-space", "raw", { ...facts, freeBytes: 100 * 1024 * 1024 }),
		);
		expect(disk.message).toContain("560.0 MiB");
		expect(disk.message).toContain("100.0 MiB is free");
	});
});
