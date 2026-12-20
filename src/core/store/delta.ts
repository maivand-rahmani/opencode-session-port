/**
 * Format v2 delta checkpoints: pure logic (owner-approved 2026-12-20).
 *
 * A delta checkpoint is two kinds of encrypted object:
 * - Chunks in `<project>/.sessionport/store/chunks/`. A chunk is a run of
 *   consecutive messages of one session, stored once and reused by later
 *   checkpoints while those messages stay unchanged.
 * - A manifest, written as an ordinary checkpoint artifact
 *   (`checkpoint-*.sessionport`) through the existing container with the
 *   authenticated delta-manifest header flag. It holds every session's info
 *   and, per session, the ordered list of chunks that hold its messages, plus
 *   the SHA-256 of the exact serialized payload it stands for. The manifest is
 *   the commit point: chunks are written first, the manifest last.
 *
 * Keys. One Argon2id derivation per store (the experimental profile's costs,
 * the store's own random salt kept in the plaintext `STORE` header), then
 * `crypto_kdf_derive_from_key` subkeys under context "SPstore1":
 * 1 = chunk-ID MAC key, 2 = chunk encryption key, 3 = key-check key.
 *
 * Chunk identity. `id = hex(BLAKE2b-256(key = chunk-ID key, chunk plaintext))`.
 * A keyed MAC, not a plain hash, so nobody without the password can test
 * whether the store holds a given plaintext. Equal plaintexts share one file.
 *
 * Chunk encoding. `"SPCHUNK1" || nonce(24) || XChaCha20-Poly1305-IETF(
 * Brotli-9(plaintext))`, with AAD `"SPCHUNK1" || id(32 bytes)`. Reading
 * authenticates, decompresses under the policy cap, and recomputes the MAC,
 * so a chunk stored under the wrong name fails closed.
 *
 * Chunking. Per session, messages are packed greedily in order until the
 * next message would push the chunk past `targetChunkBytes` of serialized
 * JSON. The boundaries depend only on the messages themselves, so an
 * appended history reuses every full chunk and rewrites only the session's
 * last, partial chunk.
 *
 * Plaintext only ever exists in memory: chunks and manifests are written as
 * ciphertext (A-03).
 */
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { createHash } from "node:crypto";
import sodium from "libsodium-wrappers-sumo";
import { snapshotJsonValue, type CheckpointPayload, type JsonObject } from "../contracts/index.ts";
import { serializeCheckpointPayload, serializeCheckpointPayloadChunks } from "../sessions/index.ts";

/* ------------------------------------------------------------------ errors */

export type DeltaStoreErrorCode =
	| "invalid-store-header"
	| "store-password-mismatch"
	| "invalid-manifest"
	| "chunk-missing"
	| "chunk-invalid"
	| "payload-mismatch"
	/** Another checkpoint or store cleanup holds the store lock. */
	| "store-busy";

export class DeltaStoreError extends Error {
	readonly code: DeltaStoreErrorCode;

	constructor(code: DeltaStoreErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "DeltaStoreError";
		this.code = code;
	}
}

/* ------------------------------------------------------------- constants */

export const DELTA_MANIFEST_FORMAT = "sessionport-delta-manifest";
export const DELTA_MANIFEST_VERSION = 2;
/** Chunk packing target in serialized message bytes (measured choice, 2026-12-20 storage matrix). */
export const DEFAULT_DELTA_CHUNK_TARGET_BYTES = 256 * 1024;
export const CHUNK_BROTLI_QUALITY = 9;

const STORE_MAGIC = new TextEncoder().encode("SPSTORE1");
const CHUNK_MAGIC = new TextEncoder().encode("SPCHUNK1");
const STORE_HEADER_VERSION = 1;
const KDF_ALG_ARGON2ID13 = 2;
export const STORE_SALT_BYTES = 16;
const KEY_CHECK_BYTES = 32;
/** magic 8 + version 1 + kdf alg 1 + profile code 1 + reserved 1 + salt 16 + key check 32 */
export const STORE_HEADER_BYTES = 8 + 4 + STORE_SALT_BYTES + KEY_CHECK_BYTES;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;
const KDF_CONTEXT = "SPstore1";
const KEY_CHECK_MESSAGE = new TextEncoder().encode("sessionport-store-key-check-v1");
const CHUNK_ID_PATTERN = /^[0-9a-f]{64}$/;

/* ------------------------------------------------------------------ keys */

export interface StoreKdfParameters {
	readonly profileCode: number;
	readonly opsLimit: number;
	readonly memLimit: number;
}

export interface StoreKeys {
	readonly chunkId: Uint8Array;
	readonly chunkEncryption: Uint8Array;
	readonly keyCheck: Uint8Array;
}

export interface StoreHeader {
	readonly profileCode: number;
	readonly salt: Uint8Array;
	readonly keyCheck: Uint8Array;
}

export async function deriveStoreKeys(kdf: StoreKdfParameters, password: Uint8Array, salt: Uint8Array): Promise<StoreKeys> {
	await sodium.ready;
	if (salt.length !== STORE_SALT_BYTES) throw new DeltaStoreError("invalid-store-header", "store salt has the wrong size");
	const master = sodium.crypto_pwhash(32, password, salt, kdf.opsLimit, kdf.memLimit, sodium.crypto_pwhash_ALG_ARGON2ID13);
	try {
		return {
			chunkId: sodium.crypto_kdf_derive_from_key(32, 1, KDF_CONTEXT, master),
			chunkEncryption: sodium.crypto_kdf_derive_from_key(32, 2, KDF_CONTEXT, master),
			keyCheck: sodium.crypto_kdf_derive_from_key(32, 3, KDF_CONTEXT, master),
		};
	} finally {
		sodium.memzero(master);
	}
}

/** Keyed value that proves a password matches a store without revealing the keys. */
export function keyCheckValue(keys: StoreKeys): Uint8Array {
	return sodium.crypto_generichash(KEY_CHECK_BYTES, KEY_CHECK_MESSAGE, keys.keyCheck);
}

export function newStoreSalt(): Uint8Array {
	return sodium.randombytes_buf(STORE_SALT_BYTES);
}

export function encodeStoreHeader(header: StoreHeader): Uint8Array {
	const out = new Uint8Array(STORE_HEADER_BYTES);
	out.set(STORE_MAGIC, 0);
	out[8] = STORE_HEADER_VERSION;
	out[9] = KDF_ALG_ARGON2ID13;
	out[10] = header.profileCode;
	out[11] = 0;
	out.set(header.salt, 12);
	out.set(header.keyCheck, 12 + STORE_SALT_BYTES);
	return out;
}

export function decodeStoreHeader(bytes: Uint8Array): StoreHeader {
	if (bytes.length !== STORE_HEADER_BYTES) throw new DeltaStoreError("invalid-store-header", "store header has the wrong size");
	for (let index = 0; index < STORE_MAGIC.length; index++) {
		if (bytes[index] !== STORE_MAGIC[index]) throw new DeltaStoreError("invalid-store-header", "store header magic is wrong");
	}
	if (bytes[8] !== STORE_HEADER_VERSION || bytes[9] !== KDF_ALG_ARGON2ID13 || bytes[11] !== 0) {
		throw new DeltaStoreError("invalid-store-header", "store header version or algorithm is not supported");
	}
	return {
		profileCode: bytes[10]!,
		salt: bytes.slice(12, 12 + STORE_SALT_BYTES),
		keyCheck: bytes.slice(12 + STORE_SALT_BYTES),
	};
}

/** Fails with `store-password-mismatch` unless `keys` match the header's key check. */
export function requireMatchingKeys(header: StoreHeader, keys: StoreKeys): void {
	if (!sodium.memcmp(keyCheckValue(keys), header.keyCheck)) {
		throw new DeltaStoreError(
			"store-password-mismatch",
			"the password does not match the password this project's checkpoint store was created with",
		);
	}
}

/* ---------------------------------------------------------------- chunks */

export interface PlannedChunk {
	readonly id: string;
	readonly plaintext: Uint8Array;
	readonly messageCount: number;
}

export interface ManifestSegment {
	readonly chunk: string;
	readonly count: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** Exact serialized JSON text of one message, as the checkpoint serializer writes it. */
function messageText(message: JsonObject, label: string): string {
	const text = JSON.stringify(snapshotJsonValue(message, label));
	if (typeof text !== "string") throw new TypeError(`message did not serialize at ${label}`);
	return text;
}

export function chunkIdOf(keys: StoreKeys, plaintext: Uint8Array): string {
	return Buffer.from(sodium.crypto_generichash(32, plaintext, keys.chunkId)).toString("hex");
}

/** Greedy, history-stable packing of one session's messages into chunks. */
export function planSessionChunks(
	keys: StoreKeys,
	messages: readonly JsonObject[],
	targetChunkBytes: number,
	label: string,
): PlannedChunk[] {
	const chunks: PlannedChunk[] = [];
	let pending: string[] = [];
	let pendingBytes = 0;
	const flush = () => {
		if (pending.length === 0) return;
		const plaintext = encoder.encode(`[${pending.join(",")}]`);
		chunks.push({ id: chunkIdOf(keys, plaintext), plaintext, messageCount: pending.length });
		pending = [];
		pendingBytes = 0;
	};
	for (let index = 0; index < messages.length; index++) {
		const text = messageText(messages[index]!, `${label}.messages[${index}]`);
		const bytes = Buffer.byteLength(text, "utf8");
		if (pending.length > 0 && pendingBytes + bytes > targetChunkBytes) flush();
		pending.push(text);
		pendingBytes += bytes + 1;
	}
	flush();
	return chunks;
}

function aadFor(id: string): Uint8Array {
	const aad = new Uint8Array(CHUNK_MAGIC.length + 32);
	aad.set(CHUNK_MAGIC, 0);
	aad.set(Buffer.from(id, "hex"), CHUNK_MAGIC.length);
	return aad;
}

export function sealChunk(keys: StoreKeys, chunk: PlannedChunk): Uint8Array {
	const compressed = brotliCompressSync(chunk.plaintext, {
		params: {
			[constants.BROTLI_PARAM_QUALITY]: CHUNK_BROTLI_QUALITY,
			[constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
			[constants.BROTLI_PARAM_SIZE_HINT]: chunk.plaintext.byteLength,
		},
	});
	const nonce = sodium.randombytes_buf(NONCE_BYTES);
	const sealed = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(compressed, aadFor(chunk.id), null, nonce, keys.chunkEncryption);
	const out = new Uint8Array(CHUNK_MAGIC.length + NONCE_BYTES + sealed.byteLength);
	out.set(CHUNK_MAGIC, 0);
	out.set(nonce, CHUNK_MAGIC.length);
	out.set(sealed, CHUNK_MAGIC.length + NONCE_BYTES);
	return out;
}

/** Authenticates, decompresses (bounded) and identity-checks one chunk; returns its messages. */
export function openChunk(keys: StoreKeys, id: string, bytes: Uint8Array, maxPlaintextBytes: number): JsonObject[] {
	const fail = (message: string, cause?: unknown): never => {
		throw new DeltaStoreError("chunk-invalid", `chunk ${id.slice(0, 12)}… ${message}`, cause === undefined ? undefined : { cause });
	};
	if (bytes.length < CHUNK_MAGIC.length + NONCE_BYTES + TAG_BYTES) fail("is too short");
	for (let index = 0; index < CHUNK_MAGIC.length; index++) if (bytes[index] !== CHUNK_MAGIC[index]) fail("has the wrong magic");
	const nonce = bytes.subarray(CHUNK_MAGIC.length, CHUNK_MAGIC.length + NONCE_BYTES);
	let compressed: Uint8Array;
	try {
		compressed = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
			null,
			bytes.subarray(CHUNK_MAGIC.length + NONCE_BYTES),
			aadFor(id),
			nonce,
			keys.chunkEncryption,
		);
	} catch (error) {
		return fail("failed authentication", error);
	}
	let plaintext: Uint8Array;
	try {
		plaintext = brotliDecompressSync(compressed, { maxOutputLength: Math.max(1, maxPlaintextBytes) });
	} catch (error) {
		return fail("did not decompress within the size limit", error);
	}
	if (chunkIdOf(keys, plaintext) !== id) fail("does not match its identity");
	let parsed: unknown;
	try {
		parsed = JSON.parse(decoder.decode(plaintext));
	} catch (error) {
		return fail("is not valid JSON", error);
	}
	if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((item) => typeof item === "object" && item !== null && !Array.isArray(item))) {
		fail("is not a non-empty list of message objects");
	}
	return parsed as JsonObject[];
}

/* -------------------------------------------------------------- manifest */

export interface DeltaManifest {
	readonly format: typeof DELTA_MANIFEST_FORMAT;
	readonly version: typeof DELTA_MANIFEST_VERSION;
	readonly store: { readonly profileCode: number; readonly salt: string };
	/** SHA-256 (hex) of the exact serialized payload this manifest stands for. */
	readonly payloadSha256: string;
	readonly payloadBytes: number;
	readonly sessions: readonly { readonly info: JsonObject; readonly segments: readonly ManifestSegment[] }[];
}

/**
 * Plans every chunk and the manifest for a collected payload. Each chunk is
 * handed to `onChunk` (which writes it when absent) as soon as it is planned
 * and is not retained, so peak memory stays near one session's chunks. The
 * payload digest and size come from the streaming serializer, so no
 * whole-payload copy is made. Chunks are emitted before the manifest exists:
 * the caller writes the manifest last.
 */
export async function buildDeltaCheckpoint(
	payload: CheckpointPayload,
	keys: StoreKeys,
	header: Pick<StoreHeader, "profileCode" | "salt">,
	onChunk: (chunk: PlannedChunk) => Promise<void>,
	targetChunkBytes = DEFAULT_DELTA_CHUNK_TARGET_BYTES,
): Promise<DeltaManifest> {
	const digest = createHash("sha256");
	let payloadBytes = 0;
	for await (const piece of serializeCheckpointPayloadChunks(payload)) {
		digest.update(piece);
		payloadBytes += piece.byteLength;
	}
	const seen = new Set<string>();
	const sessions: { info: JsonObject; segments: ManifestSegment[] }[] = [];
	for (let index = 0; index < payload.sessions.length; index++) {
		const record = payload.sessions[index]!;
		const planned = planSessionChunks(keys, record.messages, targetChunkBytes, `$.sessions[${index}]`);
		for (const chunk of planned) {
			if (seen.has(chunk.id)) continue;
			seen.add(chunk.id);
			await onChunk(chunk);
		}
		sessions.push({
			info: snapshotJsonValue(record.info, `$.sessions[${index}].info`) as JsonObject,
			segments: planned.map((chunk) => ({ chunk: chunk.id, count: chunk.messageCount })),
		});
	}
	return {
		format: DELTA_MANIFEST_FORMAT,
		version: DELTA_MANIFEST_VERSION,
		store: { profileCode: header.profileCode, salt: Buffer.from(header.salt).toString("hex") },
		payloadSha256: digest.digest("hex"),
		payloadBytes,
		sessions,
	};
}

export function encodeManifest(manifest: DeltaManifest): Uint8Array {
	return encoder.encode(JSON.stringify(manifest));
}

/** Strict parse of decrypted manifest bytes. */
export function parseManifest(bytes: Uint8Array): DeltaManifest {
	const invalid = (message: string): never => {
		throw new DeltaStoreError("invalid-manifest", `delta manifest ${message}`);
	};
	let value: unknown;
	try {
		value = JSON.parse(decoder.decode(bytes));
	} catch {
		return invalid("is not valid JSON");
	}
	const isRecord = (item: unknown): item is Record<string, unknown> =>
		typeof item === "object" && item !== null && !Array.isArray(item);
	if (!isRecord(value)) invalid("is not an object");
	const root = value as Record<string, unknown>;
	if (root["format"] !== DELTA_MANIFEST_FORMAT) invalid("has an unknown format");
	if (root["version"] !== DELTA_MANIFEST_VERSION) invalid("has an unsupported version");
	const store = root["store"];
	if (!isRecord(store) || !Number.isSafeInteger(store["profileCode"]) || typeof store["salt"] !== "string" || !/^[0-9a-f]{32}$/.test(store["salt"])) {
		invalid("has a malformed store reference");
	}
	if (typeof root["payloadSha256"] !== "string" || !/^[0-9a-f]{64}$/.test(root["payloadSha256"])) invalid("has a malformed payload digest");
	if (!Number.isSafeInteger(root["payloadBytes"]) || (root["payloadBytes"] as number) < 0) invalid("has a malformed payload size");
	const sessions = root["sessions"];
	if (!Array.isArray(sessions)) invalid("has no sessions list");
	for (const session of sessions as unknown[]) {
		if (!isRecord(session) || !isRecord(session["info"]) || typeof session["info"]["id"] !== "string") invalid("has a malformed session");
		const segments = (session as Record<string, unknown>)["segments"];
		if (!Array.isArray(segments)) invalid("has a session without segments");
		for (const segment of segments as unknown[]) {
			if (
				!isRecord(segment) ||
				typeof segment["chunk"] !== "string" ||
				!CHUNK_ID_PATTERN.test(segment["chunk"]) ||
				!Number.isSafeInteger(segment["count"]) ||
				(segment["count"] as number) < 1
			) {
				invalid("has a malformed chunk reference");
			}
		}
	}
	return value as DeltaManifest;
}

/** Every chunk id a manifest references (for restore preflight and store GC). */
export function referencedChunkIds(manifest: DeltaManifest): Set<string> {
	const ids = new Set<string>();
	for (const session of manifest.sessions) for (const segment of session.segments) ids.add(segment.chunk);
	return ids;
}

/**
 * Rebuilds the exact serialized payload from a manifest. `loadChunk` must
 * return the authenticated messages of one chunk (see `openChunk`); every
 * referenced chunk is loaded and checked before anything is returned, the
 * message counts must match the manifest, and the rebuilt bytes must match
 * the manifest's SHA-256 and size. Any failure throws and returns nothing.
 */
export async function rebuildPayloadFromManifest(
	manifest: DeltaManifest,
	loadChunk: (id: string) => Promise<JsonObject[]>,
): Promise<Uint8Array> {
	const cache = new Map<string, JsonObject[]>();
	for (const id of referencedChunkIds(manifest)) cache.set(id, await loadChunk(id));
	const sessions = manifest.sessions.map((session) => {
		const messages: JsonObject[] = [];
		for (const segment of session.segments) {
			const chunk = cache.get(segment.chunk)!;
			if (chunk.length !== segment.count) {
				throw new DeltaStoreError("chunk-invalid", "a chunk holds a different number of messages than the manifest lists");
			}
			messages.push(...chunk);
		}
		return { info: session.info, messages };
	});
	const bytes = serializeCheckpointPayload({ sessions });
	if (bytes.byteLength !== manifest.payloadBytes || createHash("sha256").update(bytes).digest("hex") !== manifest.payloadSha256) {
		throw new DeltaStoreError("payload-mismatch", "the payload rebuilt from the store does not match the manifest");
	}
	return bytes;
}
