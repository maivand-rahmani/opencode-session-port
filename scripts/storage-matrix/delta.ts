/**
 * PROTOTYPE delta checkpoint store, for measurement only (Phase 0).
 *
 * This is NOT a proposed final format. It exists to measure what option A
 * (content-addressed encrypted chunks + an encrypted manifest) would cost and
 * save, with real libsodium primitives, before the owner decides the format.
 *
 * Prototype scheme (every choice here is a measurement assumption):
 * - One Argon2id derivation per checkpoint run, with the experimental profile
 *   costs (opsLimit 2, memLimit 128 MiB) and a store salt. Two subkeys via
 *   `crypto_kdf_derive_from_key`: 1 = chunk MAC key, 2 = encryption key.
 * - A message's identity is a keyed BLAKE2b-128 MAC of its exact serialized
 *   JSON (manifest field), so the manifest can tell unchanged messages without
 *   revealing equal plaintexts to anyone without the key.
 * - New or changed messages of one session are packed in order into chunks of
 *   up to `targetChunkBytes` of serialized JSON. A chunk's ID is the keyed
 *   BLAKE2b-256 MAC of its plaintext. Each chunk is compressed (Brotli q9 or
 *   gzip-6), then sealed with XChaCha20-Poly1305 (random 24-byte nonce,
 *   16-byte tag, chunk ID as AAD) and written to `store/<id[0..2]>/<id>`.
 * - The manifest lists, per session: the info JSON and an ordered list of
 *   segments `{chunk, start, count, macs[]}`. It is compressed and sealed the
 *   same way. Writing order: chunks first, manifest last.
 * - Restore resolves the manifest, decrypts and authenticates every referenced
 *   chunk, rebuilds the payload, and the measurement compares the rebuilt
 *   serialized bytes with the real serializer's bytes for the same history.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, constants, gzipSync, gunzipSync } from "node:zlib";
import sodium from "libsodium-wrappers-sumo";
import type { CheckpointPayload, JsonObject } from "../../src/core/contracts/index.ts";
import { serializeCheckpointPayload } from "../../src/core/sessions/index.ts";
import { EXPERIMENTAL_CRYPTO_POLICY_DEFINITION } from "../../src/tui/wiring/experimental-profile.ts";
import { createFixturePort, type Fixture } from "./fixture.ts";
import { collectAll, mib, sealAndWrite, serializeToBuffer } from "./common.ts";

type Codec = "brotli9" | "gzip6";

const enc = new TextEncoder();

function compress(codec: Codec, bytes: Uint8Array): Uint8Array {
	return codec === "brotli9"
		? brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength } })
		: gzipSync(bytes, { level: 6 });
}

function decompress(codec: Codec, bytes: Uint8Array): Uint8Array {
	return codec === "brotli9" ? brotliDecompressSync(bytes) : gunzipSync(bytes);
}

interface Keys {
	readonly mac: Uint8Array;
	readonly enc: Uint8Array;
}

interface Segment {
	readonly chunk: string;
	readonly start: number;
	readonly count: number;
	readonly macs: string[];
}

interface Manifest {
	readonly version: 0;
	readonly sessions: { info: JsonObject; segments: Segment[] }[];
}

class PrototypeStore {
	readonly root: string;
	readonly codec: Codec;
	readonly targetChunkBytes: number;
	readonly keys: Keys;
	chunkCount = 0;

	constructor(root: string, codec: Codec, targetChunkBytes: number, keys: Keys) {
		this.root = root;
		this.codec = codec;
		this.targetChunkBytes = targetChunkBytes;
		this.keys = keys;
		mkdirSync(join(root, "store"), { recursive: true });
	}

	private seal(plaintext: Uint8Array, aad: Uint8Array): Uint8Array {
		const nonce = sodium.randombytes_buf(24);
		const sealed = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(compress(this.codec, plaintext), aad, null, nonce, this.keys.enc);
		const out = new Uint8Array(24 + sealed.byteLength);
		out.set(nonce, 0);
		out.set(sealed, 24);
		return out;
	}

	private open(bytes: Uint8Array, aad: Uint8Array): Uint8Array {
		const plain = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, bytes.subarray(24), aad, bytes.subarray(0, 24), this.keys.enc);
		return decompress(this.codec, plain);
	}

	private chunkPath(id: string): string {
		return join(this.root, "store", id.slice(0, 2), id);
	}

	/** Writes one chunk if absent. Returns bytes written (0 when it already existed). */
	writeChunk(id: string, plaintext: Uint8Array): number {
		const path = this.chunkPath(id);
		if (existsSync(path)) return 0;
		mkdirSync(join(this.root, "store", id.slice(0, 2)), { recursive: true });
		const sealed = this.seal(plaintext, enc.encode(id));
		writeFileSync(path, sealed);
		this.chunkCount += 1;
		return sealed.byteLength;
	}

	readChunk(id: string): Uint8Array {
		return this.open(readFileSync(this.chunkPath(id)), enc.encode(id));
	}

	writeManifest(name: string, manifest: Manifest): number {
		const sealed = this.seal(enc.encode(JSON.stringify(manifest)), enc.encode(`manifest:${name}`));
		writeFileSync(join(this.root, name), sealed);
		return sealed.byteLength;
	}

	readManifest(name: string): Manifest {
		return JSON.parse(new TextDecoder().decode(this.open(readFileSync(join(this.root, name)), enc.encode(`manifest:${name}`)))) as Manifest;
	}

	/** Logical bytes and allocated blocks (4 KiB each, what `du` would count) for the chunk store. */
	diskUsage(): { logicalBytes: number; allocatedBytes: number; files: number } {
		let logicalBytes = 0, allocatedBytes = 0, files = 0;
		const walk = (directory: string) => {
			for (const entry of readdirSync(directory)) {
				const path = join(directory, entry);
				const stats = statSync(path);
				if (stats.isDirectory()) walk(path);
				else {
					files += 1;
					logicalBytes += stats.size;
					allocatedBytes += stats.blocks * 512;
				}
			}
		};
		walk(join(this.root, "store"));
		return { logicalBytes, allocatedBytes, files };
	}
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function macOf(keys: Keys, bytes: Uint8Array, length: number): string {
	return hex(sodium.crypto_generichash(length, bytes, keys.mac));
}

/** Writes one checkpoint into the store, reusing chunks for unchanged messages. */
function checkpoint(store: PrototypeStore, payload: CheckpointPayload, previous: Manifest | undefined, name: string) {
	const known = new Map<string, Map<string, { chunk: string; index: number; mac: string }>>();
	for (const session of previous?.sessions ?? []) {
		const map = new Map<string, { chunk: string; index: number; mac: string }>();
		// Message IDs are inside the chunk; the previous manifest keeps segment MACs in message order.
		known.set(session.info["id"] as string, map);
		for (const segment of session.segments) {
			segment.macs.forEach((mac, offset) => map.set(mac, { chunk: segment.chunk, index: segment.start + offset, mac }));
		}
	}
	let newChunkBytes = 0, newChunks = 0, newMessages = 0, reusedMessages = 0, newMessagePlainBytes = 0;
	const manifest: Manifest = { version: 0, sessions: [] };
	for (const record of payload.sessions) {
		const id = record.info["id"] as string;
		const previousMessages = known.get(id) ?? new Map();
		const segments: Segment[] = [];
		let pending: { json: Uint8Array; mac: string }[] = [];
		let pendingBytes = 0;
		const flush = () => {
			if (pending.length === 0) return;
			const joined = enc.encode(`[${pending.map((item) => new TextDecoder().decode(item.json)).join(",")}]`);
			const chunkID = macOf(store.keys, joined, 32);
			const written = store.writeChunk(chunkID, joined);
			if (written > 0) {
				newChunkBytes += written;
				newChunks += 1;
			}
			segments.push({ chunk: chunkID, start: 0, count: pending.length, macs: pending.map((item) => item.mac) });
			pending = [];
			pendingBytes = 0;
		};
		for (const message of record.messages) {
			const json = enc.encode(JSON.stringify(message));
			const mac = macOf(store.keys, json, 16);
			const hit = previousMessages.get(mac);
			if (hit !== undefined) {
				flush();
				reusedMessages += 1;
				const last = segments[segments.length - 1];
				if (last !== undefined && last.chunk === hit.chunk && last.start + last.count === hit.index) {
					segments[segments.length - 1] = { ...last, count: last.count + 1, macs: [...last.macs, mac] };
				} else segments.push({ chunk: hit.chunk, start: hit.index, count: 1, macs: [mac] });
				continue;
			}
			newMessages += 1;
			newMessagePlainBytes += json.byteLength;
			if (pendingBytes + json.byteLength > store.targetChunkBytes && pending.length > 0) flush();
			pending.push({ json, mac });
			pendingBytes += json.byteLength;
		}
		flush();
		manifest.sessions.push({ info: record.info, segments });
	}
	const manifestBytes = store.writeManifest(name, manifest);
	return { manifest, newChunkBytes, newChunks, newMessages, reusedMessages, newMessagePlainBytes, manifestBytes };
}

/** Rebuilds the payload from a manifest, authenticating every referenced chunk first. */
function restore(store: PrototypeStore, name: string): CheckpointPayload {
	const manifest = store.readManifest(name);
	const cache = new Map<string, JsonObject[]>();
	const sessions = manifest.sessions.map((session) => {
		const messages: JsonObject[] = [];
		for (const segment of session.segments) {
			let chunk = cache.get(segment.chunk);
			if (chunk === undefined) {
				chunk = JSON.parse(new TextDecoder().decode(store.readChunk(segment.chunk))) as JsonObject[];
				cache.set(segment.chunk, chunk);
			}
			messages.push(...chunk.slice(segment.start, segment.start + segment.count));
		}
		return { info: session.info, messages };
	});
	return { sessions };
}

/**
 * Day 0 is 30 days before the fixture's end; deltas follow at +1, +7, +30.
 * For each chunk target and codec: full-store size at day 0, bytes each later
 * checkpoint adds, manifest bytes, a byte-exact restore check, and an
 * estimate from "messages created after the previous cutoff" for comparison.
 */
export async function runDeltaMatrix(fixture: Fixture, work: string) {
	await sodium.ready;
	const day = 86_400_000;
	const day0 = fixture.options.endTime - 30 * day;
	const cutoffs = [
		{ label: "day 0 (full)", at: day0 },
		{ label: "+1 day", at: day0 + day },
		{ label: "+7 days", at: day0 + 7 * day },
		{ label: "+30 days", at: day0 + 30 * day },
	];
	// Reference: full gzip-6 artifact size via the real container at each cutoff.
	const payloads: CheckpointPayload[] = [];
	const fullArtifacts: number[] = [];
	for (const cutoff of cutoffs) {
		const payload = await collectAll(createFixturePort(fixture, cutoff.at), fixture.projectID);
		payloads.push(payload);
		const sealed = await sealAndWrite(payload, work, `full-${cutoff.at}.sessionport`);
		fullArtifacts.push(sealed.artifactBytes);
	}
	const salt = sodium.randombytes_buf(sodium.crypto_pwhash_SALTBYTES);
	const kdfStarted = performance.now();
	const master = sodium.crypto_pwhash(
		32,
		enc.encode("storage-matrix-synthetic-password"),
		salt,
		EXPERIMENTAL_CRYPTO_POLICY_DEFINITION.kdf.opsLimit,
		EXPERIMENTAL_CRYPTO_POLICY_DEFINITION.kdf.memLimit,
		sodium.crypto_pwhash_ALG_ARGON2ID13,
	);
	const kdfSeconds = Number(((performance.now() - kdfStarted) / 1000).toFixed(2));
	const keys: Keys = {
		mac: sodium.crypto_kdf_derive_from_key(32, 1, "SPchunk1", master),
		enc: sodium.crypto_kdf_derive_from_key(32, 2, "SPchunk1", master),
	};
	const variants: { codec: Codec; target: number }[] = [
		{ codec: "brotli9", target: 16 * 1024 },
		{ codec: "brotli9", target: 64 * 1024 },
		{ codec: "brotli9", target: 256 * 1024 },
		{ codec: "brotli9", target: 1024 * 1024 },
		{ codec: "gzip6", target: 256 * 1024 },
	];
	const rows = [];
	for (const variant of variants) {
		const store = new PrototypeStore(join(work, `${variant.codec}-${variant.target}`), variant.codec, variant.target, keys);
		let previous: Manifest | undefined;
		const steps = [];
		const started = performance.now();
		for (let index = 0; index < cutoffs.length; index++) {
			const name = `manifest-${index}`;
			const stepStarted = performance.now();
			const written = checkpoint(store, payloads[index]!, previous, name);
			const writeSeconds = Number(((performance.now() - stepStarted) / 1000).toFixed(2));
			const restoreStarted = performance.now();
			const rebuilt = restore(store, name);
			const restoreSeconds = Number(((performance.now() - restoreStarted) / 1000).toFixed(2));
			const expected = await serializeToBuffer(payloads[index]!);
			const actual = Buffer.from(serializeCheckpointPayload(rebuilt));
			if (!actual.equals(expected)) throw new Error(`delta restore mismatch at ${cutoffs[index]!.label}`);
			const usage = store.diskUsage();
			steps.push({
				checkpoint: cutoffs[index]!.label,
				sessions: payloads[index]!.sessions.length,
				payloadMiB: mib(expected.byteLength),
				newMessages: written.newMessages,
				reusedMessages: written.reusedMessages,
				newMessagePayloadMiB: mib(written.newMessagePlainBytes),
				addedChunks: written.newChunks,
				addedChunkMiB: mib(written.newChunkBytes),
				manifestMiB: mib(written.manifestBytes),
				addedTotalMiB: mib(written.newChunkBytes + written.manifestBytes),
				fullGzip6ArtifactMiB: mib(fullArtifacts[index]!),
				storeLogicalMiB: mib(usage.logicalBytes),
				storeAllocatedMiB: mib(usage.allocatedBytes),
				storeFiles: usage.files,
				writeSeconds,
				restoreSeconds,
				restoreByteExact: true,
			});
			previous = written.manifest;
		}
		rows.push({ codec: variant.codec, targetChunkKiB: variant.target / 1024, totalSeconds: Number(((performance.now() - started) / 1000).toFixed(1)), steps });
		console.error(`delta ${variant.codec} ${variant.target} done`);
	}
	return { kdfSeconds, cutoffs: cutoffs.map((cutoff) => ({ label: cutoff.label, at: new Date(cutoff.at).toISOString() })), rows };
}
