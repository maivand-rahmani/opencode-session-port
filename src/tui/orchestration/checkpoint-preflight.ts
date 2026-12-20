/**
 * Checkpoint preflight (2026-12-20): facts and fail-closed checks that run
 * after collection and BEFORE the password prompt.
 *
 * Why: the crypto container enforces the decompressed/compressed/artifact
 * caps while sealing, i.e. after the user has typed a password and waited
 * through the KDF and compression. The scale reproduction
 * (`docs/evidence/storage-matrix-20261220.md`) showed a ~500-session project
 * sat just under the then 512 MiB decompressed cap; one more week of history
 * moved that failure to after the password with no warning. The serialized payload
 * size is exact and cheap to know before sealing (the streaming serializer is
 * run once and only its byte count is kept), so the cap can be checked first.
 *
 * Checks, in order (each fails with `CheckpointPreflightError`):
 * 1. `payload-too-large`: the exact serialized payload is larger than the
 *    crypto policy's `maxDecompressedBytes`. The seal step would reject it.
 * 2. `insufficient-disk-space`: free space at the output directory is below
 *    the artifact's worst case. The worst case assumes no compression at all
 *    (incompressible input expands slightly in gzip) plus the exact envelope
 *    framing overhead, capped at the policy's `maxArtifactBytes`. It is a
 *    bound, not an estimate; the real artifact is usually much smaller. When
 *    the platform cannot report free space the check is skipped and the
 *    facts say so (`freeBytes: undefined`).
 *
 * Nothing here reads a password, creates a file, or changes a policy value.
 * The measured payload bytes are a by-product of serializing once more; the
 * serializer's exact-bytes guarantee means seal sees the same length.
 */
import { serializeCheckpointPayloadChunks } from "../../core/sessions/index.ts";
import type { CheckpointPayload } from "../../core/contracts/index.ts";

export type CheckpointPreflightErrorCode = "payload-too-large" | "insufficient-disk-space";

/** Facts known before the password prompt. All byte values are exact unless named as a bound. */
export interface CheckpointPreflightFacts {
	readonly sessionCount: number;
	readonly messageCount: number;
	/** Exact serialized payload bytes (what seal will compress). */
	readonly payloadBytes: number;
	/** The policy cap the payload is checked against. */
	readonly maxPayloadBytes: number;
	/** Worst-case artifact bytes (no compression), capped at the policy's artifact cap. */
	readonly worstCaseArtifactBytes: number;
	/** Free bytes at the output location, or `undefined` when the platform cannot report it. */
	readonly freeBytes: number | undefined;
}

export class CheckpointPreflightError extends Error {
	readonly code: CheckpointPreflightErrorCode;
	readonly facts: CheckpointPreflightFacts;

	constructor(code: CheckpointPreflightErrorCode, message: string, facts: CheckpointPreflightFacts) {
		super(message);
		this.name = "CheckpointPreflightError";
		this.code = code;
		this.facts = facts;
	}
}

/** Policy limits the preflight checks against; taken from the same definition the container uses. */
export interface CheckpointPreflightLimits {
	readonly maxDecompressedBytes: number;
	readonly maxArtifactBytes: number;
	/** Plaintext frame size of the container (bytes per secretstream frame before overhead). */
	readonly frameBytes: number;
}

export interface CheckpointPreflightInput {
	readonly payload: CheckpointPayload;
	readonly limits: CheckpointPreflightLimits;
	/** Directory the artifact will be written in (or the nearest existing ancestor). */
	readonly outputDirectory: string;
	/** Injected free-space probe; resolves `undefined` when unsupported. */
	readonly freeBytes: (directory: string) => Promise<number | undefined>;
}

/** Fixed bytes of the provisional envelope: 48-byte header + 24-byte secretstream header. */
const ENVELOPE_FIXED_BYTES = 72;
/** Per frame: 4-byte length prefix + 17-byte secretstream overhead. */
const ENVELOPE_PER_FRAME_BYTES = 21;
/** gzip's worst case for stored (incompressible) data: 5 bytes per 16 KiB block plus an 18-byte wrapper. */
const gzipWorstCase = (bytes: number) => bytes + Math.ceil(bytes / 16_384) * 5 + 18;

/** Worst-case artifact bytes for a payload: no compression gain, exact framing overhead. */
export function worstCaseArtifactBytes(payloadBytes: number, frameBytes: number): number {
	const compressed = gzipWorstCase(payloadBytes);
	return ENVELOPE_FIXED_BYTES + compressed + Math.max(1, Math.ceil(compressed / frameBytes)) * ENVELOPE_PER_FRAME_BYTES;
}

/** Streams the serializer once and counts its bytes; no chunk is retained. */
export async function measureSerializedPayloadBytes(payload: CheckpointPayload): Promise<number> {
	const collectGarbage = runtimeGarbageCollector();
	let bytes = 0;
	let sinceCollection = 0;
	for await (const chunk of serializeCheckpointPayloadChunks(payload)) {
		bytes += chunk.byteLength;
		sinceCollection += chunk.byteLength;
		// The measured chunks are dropped at once, but the collector does not
		// keep up on its own: without this, a 1 GiB payload raised peak RSS
		// by about 2 GiB during the measuring pass alone.
		if (collectGarbage !== undefined && sinceCollection >= MEASURE_COLLECT_EVERY_BYTES) {
			collectGarbage();
			sinceCollection = 0;
		}
	}
	collectGarbage?.();
	return bytes;
}

const MEASURE_COLLECT_EVERY_BYTES = 128 * 1024 * 1024;

/** Bun's synchronous full collection when the host runs on Bun; otherwise none. */
function runtimeGarbageCollector(): (() => void) | undefined {
	const bun = (globalThis as { Bun?: { gc?: (force: boolean) => void } }).Bun;
	const gc = bun?.gc;
	return typeof gc === "function" ? () => gc.call(bun, true) : undefined;
}

const MIB = 1024 * 1024;
const formatMiB = (bytes: number) => `${(bytes / MIB).toFixed(1)} MiB`;

export async function runCheckpointPreflight(input: CheckpointPreflightInput): Promise<CheckpointPreflightFacts> {
	const payloadBytes = await measureSerializedPayloadBytes(input.payload);
	let messageCount = 0;
	for (const record of input.payload.sessions) messageCount += record.messages.length;
	const worstCase = Math.min(worstCaseArtifactBytes(payloadBytes, input.limits.frameBytes), input.limits.maxArtifactBytes);
	const base = {
		sessionCount: input.payload.sessions.length,
		messageCount,
		payloadBytes,
		maxPayloadBytes: input.limits.maxDecompressedBytes,
		worstCaseArtifactBytes: worstCase,
	};
	if (payloadBytes > input.limits.maxDecompressedBytes) {
		const facts: CheckpointPreflightFacts = { ...base, freeBytes: undefined };
		throw new CheckpointPreflightError(
			"payload-too-large",
			`The checkpoint payload is ${formatMiB(payloadBytes)}, above the ${formatMiB(input.limits.maxDecompressedBytes)} limit`,
			facts,
		);
	}
	let freeBytes: number | undefined;
	try {
		freeBytes = await input.freeBytes(input.outputDirectory);
	} catch {
		freeBytes = undefined;
	}
	const facts: CheckpointPreflightFacts = { ...base, freeBytes };
	if (freeBytes !== undefined && freeBytes < worstCase) {
		throw new CheckpointPreflightError(
			"insufficient-disk-space",
			`The checkpoint can need up to ${formatMiB(worstCase)} and ${formatMiB(freeBytes)} is free`,
			facts,
		);
	}
	return facts;
}
