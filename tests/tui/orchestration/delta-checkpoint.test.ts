/**
 * Format v2 delta checkpoints end to end (2026-12-20): real libsodium,
 * real Brotli, real files in a temp project. Test-only minimum KDF costs.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import * as path from "node:path";
import sodium from "libsodium-wrappers-sumo";
import type { ByteSource, CheckpointPayload, JsonObject, SessionRecord } from "../../../src/core/contracts/index.ts";
import { createCheckpointCryptoFactory } from "../../../src/core/crypto/index.ts";
import { serializeCheckpointPayload } from "../../../src/core/sessions/index.ts";
import {
	DEFAULT_DELTA_CHUNK_TARGET_BYTES,
	DeltaStoreError,
	deriveStoreKeys,
	planSessionChunks,
	type StoreKdfParameters,
} from "../../../src/core/store/delta.ts";
import { acquireStoreLock, chunkPath, listStoreFiles, storeDirectoryFor } from "../../../src/tui/artifacts/chunk-store.ts";
import { PARTIAL_SUFFIX, readEncryptedArtifact, writeEncryptedArtifact } from "../../../src/tui/artifacts/files.ts";
import {
	createDeltaAwareCryptoFactory,
	planStoreGc,
	StoreGcError,
	writeDeltaChunks,
	type DeltaStoreSettings,
} from "../../../src/tui/orchestration/delta-checkpoint.ts";
import { testOnlyPolicy } from "../../core/crypto/test-only-support.ts";

const roots: string[] = [];
afterAll(async () => {
	for (const root of roots) await rm(root, { recursive: true, force: true });
});

const PASSWORD = () => new TextEncoder().encode("delta-test-password");
const OTHER_PASSWORD = () => new TextEncoder().encode("a-different-password");

async function settings(targetChunkBytes = 2_000): Promise<DeltaStoreSettings> {
	await sodium.ready;
	const kdf: StoreKdfParameters = {
		profileCode: 241,
		opsLimit: sodium.crypto_pwhash_OPSLIMIT_MIN,
		memLimit: sodium.crypto_pwhash_MEMLIMIT_MIN,
	};
	return { kdf, maxChunkPlaintextBytes: 1 << 20, targetChunkBytes };
}

function message(id: string, created: number, size = 300): JsonObject {
	return {
		id,
		type: "assistant",
		content: [{ type: "text", text: `${id} `.repeat(Math.ceil(size / (id.length + 1))) }],
		time: { created, completed: created + 1 },
	};
}

function session(id: string, count: number, offset = 0): SessionRecord {
	return {
		info: { id, projectID: "proj_delta", title: id, time: { created: 1, updated: count + offset } },
		messages: Array.from({ length: count }, (_, index) => message(`msg_${id}_${index}`, index)),
	};
}

async function project(): Promise<{ directory: string; checkpointDirectory: string }> {
	const directory = await mkdtemp(path.join(tmpdir(), "sessionport-delta-test-"));
	roots.push(directory);
	const checkpointDirectory = path.join(directory, ".sessionport");
	await mkdir(checkpointDirectory);
	return { directory, checkpointDirectory };
}

async function crypto() {
	const policy = { ...(await testOnlyPolicy({ maxArtifactBytes: 1 << 24, maxCompressedBytes: 1 << 24, maxDecompressedBytes: 1 << 24 })), compression: { codec: "brotli" as const, level: 5 } };
	const factory = await createCheckpointCryptoFactory([policy]);
	return { factory, policy, instance: await factory.create({ id: policy.id }) };
}

async function* single(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
	yield bytes;
}

/** Writes a delta checkpoint the way runCheckpointFlow does: chunks, then the sealed manifest. */
async function writeDelta(payload: CheckpointPayload, checkpointDirectory: string, name: string, password = PASSWORD()) {
	const { instance } = await crypto();
	const delta = await writeDeltaChunks(payload, password, checkpointDirectory, await settings());
	const artifactPath = path.join(checkpointDirectory, name);
	try {
		await writeEncryptedArtifact(artifactPath, await instance.seal(single(delta.manifest), PASSWORD(), { deltaManifest: true }));
	} finally {
		await delta.release();
	}
	return { artifactPath, stats: delta.stats };
}

async function openThroughWrapper(artifactPath: string, password = PASSWORD()) {
	const { factory, policy } = await crypto();
	const paths = new WeakMap<object, string>();
	const wrapper = createDeltaAwareCryptoFactory(factory, (source) => paths.get(source), await settings());
	const source: ByteSource = readEncryptedArtifact(artifactPath);
	paths.set(source, artifactPath);
	return (await wrapper.create({ id: policy.id })).openAndStage(source, password);
}

describe("delta checkpoints", () => {
	test("full, then delta: each restores to exactly its own payload, and the delta writes only new chunks", async () => {
		const { checkpointDirectory } = await project();
		const day0: CheckpointPayload = { sessions: [session("ses_a", 30), session("ses_b", 12)] };
		const first = await writeDelta(day0, checkpointDirectory, "checkpoint-1.sessionport");
		expect(first.stats.storeCreated).toBe(true);
		expect(first.stats.chunksWritten).toBe(first.stats.chunksReferenced);

		// One more day: ses_a grows by 3 messages, ses_c is new, ses_b unchanged.
		const day1: CheckpointPayload = { sessions: [session("ses_a", 33), session("ses_b", 12), session("ses_c", 4)] };
		const second = await writeDelta(day1, checkpointDirectory, "checkpoint-2.sessionport");
		expect(second.stats.storeCreated).toBe(false);
		// Only ses_a's partial last chunk(s) and ses_c are new; every full chunk is reused.
		expect(second.stats.chunksWritten).toBeLessThan(second.stats.chunksReferenced);
		expect(second.stats.chunksReferenced - second.stats.chunksWritten).toBeGreaterThanOrEqual(first.stats.chunksReferenced - 2);

		const opened0 = await openThroughWrapper(first.artifactPath);
		expect(Buffer.from(opened0.bytes).equals(Buffer.from(serializeCheckpointPayload(day0)))).toBe(true);
		const opened1 = await openThroughWrapper(second.artifactPath);
		expect(Buffer.from(opened1.bytes).equals(Buffer.from(serializeCheckpointPayload(day1)))).toBe(true);
	});

	test("chunk boundaries are stable when a history only grows", async () => {
		const keys = await deriveStoreKeys((await settings()).kdf, PASSWORD(), new Uint8Array(16));
		const before = planSessionChunks(keys, session("ses_a", 40).messages, 2_000, "a");
		const after = planSessionChunks(keys, session("ses_a", 47).messages, 2_000, "a");
		const full = before.slice(0, -1).map((chunk) => chunk.id);
		expect(after.slice(0, full.length).map((chunk) => chunk.id)).toEqual(full);
	});

	test("a missing chunk fails closed with chunk-missing and nothing is returned", async () => {
		const { checkpointDirectory } = await project();
		const payload: CheckpointPayload = { sessions: [session("ses_a", 20)] };
		const { artifactPath } = await writeDelta(payload, checkpointDirectory, "checkpoint-1.sessionport");
		const { chunks } = await listStoreFiles(storeDirectoryFor(checkpointDirectory));
		await unlink(chunks[0]!.path);
		await expect(openThroughWrapper(artifactPath)).rejects.toMatchObject({ code: "chunk-missing" });
	});

	test("a corrupted or renamed chunk fails closed with chunk-invalid", async () => {
		const { checkpointDirectory } = await project();
		const { artifactPath } = await writeDelta({ sessions: [session("ses_a", 20)] }, checkpointDirectory, "c.sessionport");
		const store = storeDirectoryFor(checkpointDirectory);
		const [first, second] = (await listStoreFiles(store)).chunks;
		// Swap two chunks' contents: the AAD binds each chunk to its id, so both fail authentication.
		const firstBytes = await Bun.file(first!.path).bytes();
		const secondBytes = await Bun.file(second!.path).bytes();
		await writeFile(first!.path, secondBytes);
		await writeFile(second!.path, firstBytes);
		await expect(openThroughWrapper(artifactPath)).rejects.toMatchObject({ code: "chunk-invalid" });
	});

	test("a different password for an existing store is refused before any chunk is written", async () => {
		const { checkpointDirectory } = await project();
		await writeDelta({ sessions: [session("ses_a", 5)] }, checkpointDirectory, "c1.sessionport");
		const before = (await listStoreFiles(storeDirectoryFor(checkpointDirectory))).chunks.length;
		await expect(
			writeDeltaChunks({ sessions: [session("ses_z", 9)] }, OTHER_PASSWORD(), checkpointDirectory, await settings()),
		).rejects.toMatchObject({ code: "store-password-mismatch" });
		expect((await listStoreFiles(storeDirectoryFor(checkpointDirectory))).chunks.length).toBe(before);
	});

	test("self-contained gzip and Brotli artifacts still open through the delta-aware wrapper", async () => {
		const { checkpointDirectory } = await project();
		const payload: CheckpointPayload = { sessions: [session("ses_a", 3)] };
		const gzipPolicy = await testOnlyPolicy({ id: "gzip-old" });
		const gzipFactory = await createCheckpointCryptoFactory([gzipPolicy]);
		const artifactPath = path.join(checkpointDirectory, "old.sessionport");
		await writeEncryptedArtifact(
			artifactPath,
			await (await gzipFactory.create({ id: "gzip-old" })).seal(single(serializeCheckpointPayload(payload)), PASSWORD()),
		);
		const wrapper = createDeltaAwareCryptoFactory(gzipFactory, () => undefined, await settings());
		const opened = await (await wrapper.create({ id: "gzip-old" })).openAndStage(readEncryptedArtifact(artifactPath), PASSWORD());
		expect(Buffer.from(opened.bytes).equals(Buffer.from(serializeCheckpointPayload(payload)))).toBe(true);
	});
});

describe("scale", () => {
	test("1000 sessions: the delta checkpoint restores byte-exact, and one changed session rewrites only its own chunk", async () => {
		const { checkpointDirectory } = await project();
		const many = (grow: number): CheckpointPayload => ({
			sessions: Array.from({ length: 1000 }, (_, index) =>
				session(`ses_${String(index).padStart(4, "0")}`, index === 500 ? 6 + grow : 6),
			),
		});
		const shipped = await settings(DEFAULT_DELTA_CHUNK_TARGET_BYTES);
		const { instance } = await crypto();
		const write = async (payload: CheckpointPayload, name: string) => {
			const delta = await writeDeltaChunks(payload, PASSWORD(), checkpointDirectory, shipped);
			const artifactPath = path.join(checkpointDirectory, name);
			await writeEncryptedArtifact(artifactPath, await instance.seal(single(delta.manifest), PASSWORD(), { deltaManifest: true }));
			await delta.release();
			return { artifactPath, stats: delta.stats };
		};

		const day0 = many(0);
		const first = await write(day0, "checkpoint-1.sessionport");
		expect(first.stats.chunksReferenced).toBe(1000);
		expect(first.stats.chunksWritten).toBe(1000);

		const day1 = many(1);
		const second = await write(day1, "checkpoint-2.sessionport");
		expect(second.stats.chunksReferenced).toBe(1000);
		expect(second.stats.chunksWritten).toBe(1);

		for (const [artifactPath, payload] of [[first.artifactPath, day0], [second.artifactPath, day1]] as const) {
			const opened = await openThroughWrapper(artifactPath);
			expect(Buffer.from(opened.bytes).equals(Buffer.from(serializeCheckpointPayload(payload)))).toBe(true);
		}
		expect((await listStoreFiles(storeDirectoryFor(checkpointDirectory))).chunks.length).toBe(1001);
	}, 120_000);
});

describe("store GC", () => {
	test("lists only chunks no remaining delta checkpoint uses, plus leftover temporary files", async () => {
		const { checkpointDirectory } = await project();
		const first = await writeDelta({ sessions: [session("ses_old", 15)] }, checkpointDirectory, "checkpoint-1.sessionport");
		const second = await writeDelta({ sessions: [session("ses_new", 6)] }, checkpointDirectory, "checkpoint-2.sessionport");
		const store = storeDirectoryFor(checkpointDirectory);
		await writeFile(path.join(store, `leftover${PARTIAL_SUFFIX}abc`), "partial");
		const { instance } = await crypto();
		const open = (file: string) => instance.openAndStage(readEncryptedArtifact(file), PASSWORD());

		const keepBoth = await planStoreGc({ checkpointDirectory, openArtifact: open });
		expect(keepBoth.deltaCheckpoints).toBe(2);
		expect(keepBoth.unreferenced).toEqual([]);
		expect(keepBoth.partials.map((file) => path.basename(file.path))).toEqual([`leftover${PARTIAL_SUFFIX}abc`]);

		await unlink(first.artifactPath);
		const afterDelete = await planStoreGc({ checkpointDirectory, openArtifact: open });
		expect(afterDelete.unreferenced.length).toBe(first.stats.chunksReferenced);
		expect(afterDelete.referencedChunks).toBe(second.stats.chunksReferenced);
		// Planning deleted nothing.
		expect((await listStoreFiles(store)).chunks.length).toBe(first.stats.chunksReferenced + second.stats.chunksReferenced);
		// And the remaining checkpoint still restores after the unreferenced chunks are gone.
		for (const file of afterDelete.unreferenced) await unlink(file.path);
		expect((await openThroughWrapper(second.artifactPath)).bytes.byteLength).toBeGreaterThan(0);
	});

	test("refuses to plan when a delta checkpoint cannot be opened", async () => {
		const { checkpointDirectory } = await project();
		await writeDelta({ sessions: [session("ses_a", 4)] }, checkpointDirectory, "checkpoint-1.sessionport");
		const { instance } = await crypto();
		await expect(
			planStoreGc({
				checkpointDirectory,
				openArtifact: (file) => instance.openAndStage(readEncryptedArtifact(file), OTHER_PASSWORD()),
			}),
		).rejects.toBeInstanceOf(StoreGcError);
	});
});

describe("crash safety", () => {
	test("a process killed while writing chunks leaves no checkpoint and no file under a chunk's final name that is referenced", async () => {
		const { checkpointDirectory } = await project();
		const deltaModule = path.resolve(import.meta.dir, "../../../src/tui/orchestration/delta-checkpoint.ts");
		const sodiumModule = require.resolve("libsodium-wrappers-sumo");
		const script = `
			import sodium from ${JSON.stringify(sodiumModule)};
			import { writeDeltaChunks } from ${JSON.stringify(deltaModule)};
			await sodium.ready;
			let written = 0;
			const sessions = Array.from({ length: 6 }, (_, s) => ({
				info: { id: "ses_" + s, projectID: "p", time: { created: 1, updated: 2 } },
				get messages() {
					if (s === 4) process.kill(process.pid, "SIGKILL");
					return Array.from({ length: 20 }, (_, i) => ({ id: "msg_" + s + "_" + i, type: "user", text: "x".repeat(400), time: { created: i } }));
				},
			}));
			await writeDeltaChunks({ sessions }, new TextEncoder().encode("pw"), ${JSON.stringify(checkpointDirectory)}, {
				kdf: { profileCode: 241, opsLimit: sodium.crypto_pwhash_OPSLIMIT_MIN, memLimit: sodium.crypto_pwhash_MEMLIMIT_MIN },
				maxChunkPlaintextBytes: 1 << 20,
				targetChunkBytes: 2000,
			});
		`;
		const child = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
		expect(child.status === 0).toBe(false);
		// No manifest was written, so no checkpoint refers to anything.
		expect((await readdir(checkpointDirectory)).filter((name) => name.endsWith(".sessionport"))).toEqual([]);
		const { instance } = await crypto();
		const plan = await planStoreGc({
			checkpointDirectory,
			openArtifact: (file) => instance.openAndStage(readEncryptedArtifact(file), PASSWORD()),
		});
		expect(plan.deltaCheckpoints).toBe(0);
		expect(plan.referencedChunks).toBe(0);
		// Whatever chunks exist are complete files under their final names and are all reclaimable.
		const { chunks } = await listStoreFiles(storeDirectoryFor(checkpointDirectory));
		expect(plan.unreferenced.length).toBe(chunks.length);
		for (const chunk of chunks) expect(chunkPath(storeDirectoryFor(checkpointDirectory), chunk.id!)).toBe(chunk.path);
		// The killed process left its store lock behind; its process is gone, so
		// the next checkpoint replaces that stale lock instead of staying blocked.
		const next = await writeDeltaChunks({ sessions: [session("ses_after", 3)] }, new TextEncoder().encode("pw"), checkpointDirectory, await settings());
		await next.release();
		expect(next.stats.chunksReferenced).toBeGreaterThan(0);
	});
});

describe("store lock", () => {
	test("a checkpoint holding the lock makes another checkpoint and store cleanup stop as busy, and release frees it", async () => {
		const { checkpointDirectory } = await project();
		const first = await writeDeltaChunks({ sessions: [session("ses_a", 4)] }, PASSWORD(), checkpointDirectory, await settings());
		await expect(
			writeDeltaChunks({ sessions: [session("ses_b", 4)] }, PASSWORD(), checkpointDirectory, await settings()),
		).rejects.toMatchObject({ code: "store-busy" });
		await expect(acquireStoreLock(storeDirectoryFor(checkpointDirectory), "cleanup")).rejects.toMatchObject({ code: "store-busy" });
		await first.release();
		const release = await acquireStoreLock(storeDirectoryFor(checkpointDirectory), "cleanup");
		await release();
	});

	test("a failed checkpoint releases the lock", async () => {
		const { checkpointDirectory } = await project();
		await (await writeDeltaChunks({ sessions: [session("ses_a", 2)] }, PASSWORD(), checkpointDirectory, await settings())).release();
		await expect(
			writeDeltaChunks({ sessions: [session("ses_b", 2)] }, OTHER_PASSWORD(), checkpointDirectory, await settings()),
		).rejects.toMatchObject({ code: "store-password-mismatch" });
		await (await acquireStoreLock(storeDirectoryFor(checkpointDirectory), "cleanup"))();
	});

	test("a lock held by a live process is never taken over", async () => {
		const { checkpointDirectory } = await project();
		const store = storeDirectoryFor(checkpointDirectory);
		await mkdir(store, { recursive: true });
		await writeFile(path.join(store, "LOCK"), JSON.stringify({ pid: process.pid, host: hostname(), purpose: "checkpoint", token: "someone-else" }));
		await expect(acquireStoreLock(store, "cleanup")).rejects.toMatchObject({ code: "store-busy" });
		expect(JSON.parse(await Bun.file(path.join(store, "LOCK")).text()).token).toBe("someone-else");
	});
});

test("DeltaStoreError carries a stable code", () => {
	expect(new DeltaStoreError("chunk-missing", "x").code).toBe("chunk-missing");
});
