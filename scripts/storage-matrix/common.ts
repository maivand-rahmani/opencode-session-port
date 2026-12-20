/** Shared helpers for the storage matrix steps (kept apart from `matrix.ts` to avoid an import cycle). */
import { join, resolve } from "node:path";
import {
	collectCheckpointPayloadWithDependencies,
	serializeCheckpointPayloadChunks,
	type SessionCollectionPolicy,
} from "../../src/core/sessions/index.ts";
import { createCheckpointCryptoFactory } from "../../src/core/crypto/index.ts";
import { readEncryptedArtifact, writeEncryptedArtifact } from "../../src/tui/artifacts/files.ts";
import {
	EXPERIMENTAL_CRYPTO_POLICY,
	EXPERIMENTAL_CRYPTO_POLICY_DEFINITION,
} from "../../src/tui/wiring/experimental-profile.ts";
import type { CheckpointPayload } from "../../src/core/contracts/index.ts";
import type { createFixturePort } from "./fixture.ts";

const MIB = 1024 * 1024;

export const REPO_ROOT = resolve(import.meta.dir, "../..");

/** Measurement-only collection policy: same page sizes, caps opened so the matrix can measure past them. */
export const MEASUREMENT_COLLECTION_POLICY: SessionCollectionPolicy = {
	sessionPageSize: 50,
	messagePageSize: 200,
	maxSessions: 100_000,
	maxMessagesPerSession: 100_000,
	maxTotalMessages: 10_000_000,
};

/** A fixed, test-only password. Never a real credential. */
export const MEASUREMENT_PASSWORD = () => new TextEncoder().encode("storage-matrix-synthetic-password");

export const mib = (bytes: number) => Number((bytes / MIB).toFixed(2));
export const rssMiB = () => Number((process.resourceUsage().maxRSS / 1024).toFixed(1));
export const seconds = (startMs: number) => Number(((performance.now() - startMs) / 1000).toFixed(2));

export async function collectAll(port: ReturnType<typeof createFixturePort>, projectID: string): Promise<CheckpointPayload> {
	return collectCheckpointPayloadWithDependencies(port, { projectID, policy: MEASUREMENT_COLLECTION_POLICY });
}

export async function serializeToBuffer(payload: CheckpointPayload): Promise<Buffer> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of serializeCheckpointPayloadChunks(payload)) chunks.push(chunk);
	return Buffer.concat(chunks);
}

/** Exact bytes the current envelope adds around `compressedBytes` with 64 KiB frames. */
export function envelopeOverhead(compressedBytes: number): number {
	const frameBytes = EXPERIMENTAL_CRYPTO_POLICY_DEFINITION.framing.chunkBytes;
	const frames = Math.max(1, Math.ceil(compressedBytes / frameBytes));
	return 48 + 24 + frames * (4 + 17);
}

/** Seals with the real experimental container and writes through the real artifact writer. */
export async function sealAndWrite(payload: CheckpointPayload, directory: string, name: string) {
	const factory = await createCheckpointCryptoFactory([EXPERIMENTAL_CRYPTO_POLICY_DEFINITION]);
	const crypto = await factory.create(EXPERIMENTAL_CRYPTO_POLICY);
	const password = MEASUREMENT_PASSWORD();
	const started = performance.now();
	const sealed = await crypto.seal(serializeCheckpointPayloadChunks(payload), password);
	const path = join(directory, name);
	const bytes = await writeEncryptedArtifact(path, sealed);
	const sealSeconds = seconds(started);
	const openStarted = performance.now();
	const opened = await crypto.openAndStage(readEncryptedArtifact(path), MEASUREMENT_PASSWORD());
	const openSeconds = seconds(openStarted);
	return { path, artifactBytes: bytes, sealSeconds, openSeconds, openedPayloadBytes: opened.bytes.byteLength };
}

