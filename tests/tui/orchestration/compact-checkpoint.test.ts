/**
 * Compact checkpoints (owner-approved 2026-12-20): `/checkpoint --compact`
 * leaves out reasoning items, and the authenticated header says so.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import sodium from "libsodium-wrappers-sumo";
import type { CheckpointPayload, JsonObject } from "../../../src/core/contracts/index.ts";
import { createCheckpointCryptoFactory } from "../../../src/core/crypto/index.ts";
import { compactCheckpointPayload, serializeCheckpointPayload } from "../../../src/core/sessions/index.ts";
import { readEncryptedArtifact, writeEncryptedArtifact } from "../../../src/tui/artifacts/files.ts";
import { createDeltaAwareCryptoFactory, writeDeltaChunks } from "../../../src/tui/orchestration/delta-checkpoint.ts";
import { parseCheckpointArguments } from "../../../src/tui/wiring/composition.ts";
import { reportCompactRestore } from "../../../src/tui/wiring/reports.ts";
import { testOnlyPolicy } from "../../core/crypto/test-only-support.ts";

const roots: string[] = [];
afterAll(async () => {
	for (const root of roots) await rm(root, { recursive: true, force: true });
});

const PASSWORD = () => new TextEncoder().encode("compact-test-password");

function message(id: string, content: unknown): JsonObject {
	return { id, type: "assistant", content, time: { created: 1, completed: 2 } } as JsonObject;
}

const payload: CheckpointPayload = {
	sessions: [
		{
			info: { id: "ses_a", projectID: "proj", title: "a" },
			messages: [
				message("m1", [
					{ type: "reasoning", text: "thinking ".repeat(50) },
					{ type: "text", text: "answer" },
					{ type: "tool", state: { content: [{ type: "text", text: "output" }] } },
				]),
				message("m2", [{ type: "text", text: "no reasoning here" }]),
				message("m3", "not an array"),
				message("m4", [{ type: "reasoning", text: "only reasoning" }]),
			],
		},
	],
};

async function* single(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
	yield bytes;
}

/** Buffers a sealed stream so it can be opened again as a fresh source. */
async function collect(source: AsyncIterable<Uint8Array>): Promise<AsyncGenerator<Uint8Array>> {
	const parts: Uint8Array[] = [];
	for await (const part of source) parts.push(part);
	return single(Buffer.concat(parts));
}

describe("compactCheckpointPayload", () => {
	test("leaves out reasoning items and nothing else", () => {
		const { payload: compacted, stats } = compactCheckpointPayload(payload);
		expect(stats).toEqual({ reasoningItemsDropped: 2, messagesChanged: 2 });
		const [m1, m2, m3, m4] = compacted.sessions[0]!.messages;
		expect(m1!["content"]).toEqual([
			{ type: "text", text: "answer" },
			{ type: "tool", state: { content: [{ type: "text", text: "output" }] } },
		]);
		expect(m1!["time"]).toEqual({ created: 1, completed: 2 });
		// Unchanged messages are passed through as the same objects.
		expect(m2).toBe(payload.sessions[0]!.messages[1]);
		expect(m3).toBe(payload.sessions[0]!.messages[2]);
		expect(m4!["content"]).toEqual([]);
		expect(compacted.sessions[0]!.info).toBe(payload.sessions[0]!.info);
		// The input is not changed.
		expect((payload.sessions[0]!.messages[0]!["content"] as unknown[]).length).toBe(3);
	});
});

describe("parseCheckpointArguments", () => {
	test("accepts --compact and --self-contained in either order, then a path", () => {
		expect(parseCheckpointArguments(undefined)).toEqual({ explicitOutputPath: undefined, selfContained: false, compact: false });
		expect(parseCheckpointArguments("--compact")).toEqual({ explicitOutputPath: undefined, selfContained: false, compact: true });
		expect(parseCheckpointArguments("--compact --self-contained")).toEqual({ explicitOutputPath: undefined, selfContained: true, compact: true });
		expect(parseCheckpointArguments("--self-contained --compact out.sessionport")).toEqual({ explicitOutputPath: "out.sessionport", selfContained: true, compact: true });
		expect(parseCheckpointArguments("--compact /tmp/a b.sessionport")).toEqual({ explicitOutputPath: "/tmp/a b.sessionport", selfContained: true, compact: true });
		expect(parseCheckpointArguments("-- --compact")).toEqual({ explicitOutputPath: "--compact", selfContained: true, compact: false });
	});
});

describe("compact flag in the container", () => {
	test("a compact self-contained artifact opens with compact: true; a normal one does not", async () => {
		const policy = { ...(await testOnlyPolicy()), compression: { codec: "brotli" as const, level: 5 } };
		const crypto = await (await createCheckpointCryptoFactory([policy])).create({ id: policy.id });
		const bytes = serializeCheckpointPayload(compactCheckpointPayload(payload).payload);
		const compactOpened = await crypto.openAndStage(await collect(await crypto.seal(single(bytes), PASSWORD(), { compact: true })), PASSWORD());
		expect(compactOpened.compact).toBe(true);
		const plainOpened = await crypto.openAndStage(await collect(await crypto.seal(single(bytes), PASSWORD())), PASSWORD());
		expect(plainOpened.compact).toBeUndefined();
	});

	test("a compact delta checkpoint keeps the flag through the store-backed restore", async () => {
		await sodium.ready;
		const directory = await mkdtemp(path.join(tmpdir(), "sessionport-compact-test-"));
		roots.push(directory);
		const checkpointDirectory = path.join(directory, ".sessionport");
		await mkdir(checkpointDirectory);
		const settings = {
			kdf: { profileCode: 241, opsLimit: sodium.crypto_pwhash_OPSLIMIT_MIN, memLimit: sodium.crypto_pwhash_MEMLIMIT_MIN },
			maxChunkPlaintextBytes: 1 << 20,
			targetChunkBytes: 2_000,
		};
		const policy = { ...(await testOnlyPolicy()), compression: { codec: "brotli" as const, level: 5 } };
		const factory = await createCheckpointCryptoFactory([policy]);
		const crypto = await factory.create({ id: policy.id });
		const compacted = compactCheckpointPayload(payload).payload;
		const delta = await writeDeltaChunks(compacted, PASSWORD(), checkpointDirectory, settings);
		const artifactPath = path.join(checkpointDirectory, "c.sessionport");
		await writeEncryptedArtifact(artifactPath, await crypto.seal(single(delta.manifest), PASSWORD(), { deltaManifest: true, compact: true }));

		const source = readEncryptedArtifact(artifactPath);
		const wrapper = createDeltaAwareCryptoFactory(factory, (candidate) => (candidate === source ? artifactPath : undefined), settings);
		const opened = await (await wrapper.create({ id: policy.id })).openAndStage(source, PASSWORD());
		expect(opened.compact).toBe(true);
		expect(Buffer.from(opened.bytes).equals(Buffer.from(serializeCheckpointPayload(compacted)))).toBe(true);
	});
});

test("the restore notice says what a compact checkpoint does not bring back", () => {
	const notice = reportCompactRestore();
	expect(notice.variant).toBe("info");
	expect(notice.message).toContain("reasoning text");
});
