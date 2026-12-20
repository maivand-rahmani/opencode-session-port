/**
 * Format v2 delta checkpoints: writing chunks, opening manifests for restore,
 * and planning store garbage collection (owner-approved 2026-12-20).
 *
 * Write path (`writeDeltaChunks`), called after the password prompt:
 *   store header (create with a fresh salt, or check the password against
 *   the existing key check) -> one Argon2id derivation -> every chunk sealed
 *   and written (or reused when its file exists) -> manifest bytes returned.
 *   The caller then seals the manifest as an ordinary checkpoint artifact with
 *   the delta-manifest header flag and writes it last: the manifest is the
 *   commit point. A failure before that leaves only unreferenced chunks, which
 *   store GC reclaims; no checkpoint name ever refers to missing chunks.
 *
 * Read path (`createDeltaAwareCryptoFactory`): wraps the container so
 * `openAndStage` returns the exact serialized payload for delta checkpoints
 * too. The manifest is authenticated by the container first; then the store
 * header is checked, every referenced chunk is read, authenticated,
 * decompressed under the policy cap, and identity-checked, and the rebuilt
 * payload must match the manifest's SHA-256 and size. Only then are bytes
 * returned, so restore planning and import never start on a partial or
 * mismatched history. Any missing or bad chunk fails closed.
 *
 * GC (`planStoreGc`): reads the delta flag from each checkpoint's
 * authenticated header bytes (no password needed for that), opens every delta
 * manifest with the password to collect the chunks still referenced, and
 * lists the rest plus leftover temporary files. It deletes nothing; deletion
 * is a separate, confirmed call. If any delta manifest cannot be opened, GC
 * refuses rather than risk deleting chunks that manifest needs.
 */
/// <reference types="node" />
import { lstat, open, readdir } from "node:fs/promises";
import * as path from "node:path";
import type {
	AuthenticatedPayload,
	ByteSource,
	CheckpointCrypto,
	CheckpointCryptoFactory,
	CheckpointPayload,
	CryptoPolicy,
	PasswordMaterial,
} from "../../core/contracts/index.ts";
import { decodeEnvelopeHeader, ENVELOPE_HEADER_BYTES } from "../../core/crypto/envelope.ts";
import {
	buildDeltaCheckpoint,
	DEFAULT_DELTA_CHUNK_TARGET_BYTES,
	DeltaStoreError,
	deriveStoreKeys,
	encodeManifest,
	keyCheckValue,
	newStoreSalt,
	openChunk,
	parseManifest,
	rebuildPayloadFromManifest,
	referencedChunkIds,
	requireMatchingKeys,
	sealChunk,
	type StoreKdfParameters,
	type StoreKeys,
} from "../../core/store/delta.ts";
import {
	acquireStoreLock,
	chunkExists,
	ensureStoreHeader,
	listStoreFiles,
	readChunkBytes,
	readStoreHeader,
	storeDirectoryFor,
	writeChunkIfAbsent,
	type StoreFile,
} from "../artifacts/chunk-store.ts";
import { PARTIAL_SUFFIX } from "../artifacts/files.ts";

export interface DeltaStoreSettings {
	/** Store KDF: the same profile code and Argon2id costs as the checkpoint crypto profile. */
	readonly kdf: StoreKdfParameters;
	/** Cap on one chunk's decompressed bytes (the policy's decompressed cap). */
	readonly maxChunkPlaintextBytes: number;
	readonly targetChunkBytes?: number;
}

export interface DeltaWriteStats {
	/** Chunks the manifest references. */
	readonly chunksReferenced: number;
	/** Chunks written by this checkpoint (the rest already existed). */
	readonly chunksWritten: number;
	/** Ciphertext bytes written to the store by this checkpoint. */
	readonly bytesWritten: number;
	/** True when this checkpoint created the store. */
	readonly storeCreated: boolean;
}

export interface DeltaWriteResult {
	readonly manifest: Uint8Array;
	readonly stats: DeltaWriteStats;
	/**
	 * Releases the store lock taken by `writeDeltaChunks`. Call it once the
	 * manifest is published (or the checkpoint failed), so store cleanup
	 * never runs between this checkpoint's chunks and its manifest.
	 */
	readonly release: () => Promise<void>;
}

async function keysForStore(
	storeDirectory: string,
	settings: DeltaStoreSettings,
	password: PasswordMaterial,
): Promise<{ keys: StoreKeys; salt: Uint8Array; created: boolean }> {
	const existing = await readStoreHeader(storeDirectory);
	if (existing !== undefined) {
		if (existing.profileCode !== settings.kdf.profileCode) {
			throw new DeltaStoreError("invalid-store-header", "the checkpoint store uses a different key-derivation profile");
		}
		const keys = await deriveStoreKeys(settings.kdf, password, existing.salt);
		requireMatchingKeys(existing, keys);
		return { keys, salt: existing.salt, created: false };
	}
	const salt = newStoreSalt();
	const keys = await deriveStoreKeys(settings.kdf, password, salt);
	const inForce = await ensureStoreHeader(storeDirectory, { profileCode: settings.kdf.profileCode, salt, keyCheck: keyCheckValue(keys) });
	if (Buffer.from(inForce.salt).equals(Buffer.from(salt))) return { keys, salt, created: true };
	// Another writer created the store first: use theirs.
	const theirs = await deriveStoreKeys(settings.kdf, password, inForce.salt);
	requireMatchingKeys(inForce, theirs);
	return { keys: theirs, salt: inForce.salt, created: false };
}

/** Writes every chunk the payload needs and returns the manifest to seal (see module comment). */
export async function writeDeltaChunks(
	payload: CheckpointPayload,
	password: PasswordMaterial,
	checkpointDirectory: string,
	settings: DeltaStoreSettings,
): Promise<DeltaWriteResult> {
	const storeDirectory = storeDirectoryFor(checkpointDirectory);
	const release = await acquireStoreLock(storeDirectory, "checkpoint");
	try {
		return { ...(await writeChunksLocked(payload, password, storeDirectory, settings)), release };
	} catch (error) {
		await release();
		throw error;
	}
}

async function writeChunksLocked(
	payload: CheckpointPayload,
	password: PasswordMaterial,
	storeDirectory: string,
	settings: DeltaStoreSettings,
): Promise<Omit<DeltaWriteResult, "release">> {
	const { keys, salt, created } = await keysForStore(storeDirectory, settings, password);
	let chunksReferenced = 0;
	let chunksWritten = 0;
	let bytesWritten = 0;
	const manifest = await buildDeltaCheckpoint(
		payload,
		keys,
		{ profileCode: settings.kdf.profileCode, salt },
		async (chunk) => {
			chunksReferenced += 1;
			// Content addressed: an existing file already holds this exact
			// plaintext, so it is neither compressed nor encrypted again.
			if (await chunkExists(storeDirectory, chunk.id)) return;
			const written = await writeChunkIfAbsent(storeDirectory, chunk.id, sealChunk(keys, chunk));
			if (written > 0) {
				chunksWritten += 1;
				bytesWritten += written;
			}
		},
		settings.targetChunkBytes ?? DEFAULT_DELTA_CHUNK_TARGET_BYTES,
	);
	return { manifest: encodeManifest(manifest), stats: { chunksReferenced, chunksWritten, bytesWritten, storeCreated: created } };
}

/** Rebuilds the payload a delta manifest stands for, from the store beside `artifactPath`. */
export async function resolveDeltaManifest(
	manifestBytes: Uint8Array,
	artifactPath: string,
	password: PasswordMaterial,
	settings: DeltaStoreSettings,
): Promise<Uint8Array> {
	const manifest = parseManifest(manifestBytes);
	const storeDirectory = storeDirectoryFor(path.dirname(artifactPath));
	const header = await readStoreHeader(storeDirectory);
	if (header === undefined) {
		throw new DeltaStoreError("chunk-missing", "this checkpoint needs the project's checkpoint store, which is missing");
	}
	if (header.profileCode !== manifest.store.profileCode || Buffer.from(header.salt).toString("hex") !== manifest.store.salt) {
		throw new DeltaStoreError("invalid-manifest", "this checkpoint belongs to a different checkpoint store");
	}
	const keys = await deriveStoreKeys(settings.kdf, password, header.salt);
	requireMatchingKeys(header, keys);
	return rebuildPayloadFromManifest(manifest, async (id) =>
		openChunk(keys, id, await readChunkBytes(storeDirectory, id), settings.maxChunkPlaintextBytes),
	);
}

/**
 * Wraps a crypto factory so `openAndStage` resolves delta manifests.
 * `artifactPathOf` maps the `ByteSource` handed to `openAndStage` back to the
 * file it reads (the caller registers it when it opens the file); a delta
 * manifest whose file is unknown fails closed.
 */
export function createDeltaAwareCryptoFactory(
	base: CheckpointCryptoFactory,
	artifactPathOf: (source: ByteSource) => string | undefined,
	settings: DeltaStoreSettings,
): CheckpointCryptoFactory {
	return {
		async create(policy: CryptoPolicy): Promise<CheckpointCrypto> {
			const crypto = await base.create(policy);
			return {
				seal: (plaintext, password, options) => crypto.seal(plaintext, password, options),
				async openAndStage(artifact, password): Promise<AuthenticatedPayload> {
					const opened = await crypto.openAndStage(artifact, password);
					if (opened.deltaManifest !== true) return opened;
					const artifactPath = artifactPathOf(artifact);
					if (artifactPath === undefined) {
						throw new DeltaStoreError("invalid-manifest", "the checkpoint store location for this delta checkpoint is unknown");
					}
					const bytes = await resolveDeltaManifest(opened.bytes, artifactPath, password, settings);
					return {
						bytes,
						artifactIdentity: opened.artifactIdentity,
						...(opened.compact === true ? { compact: true } : {}),
					};
				},
			};
		},
	};
}

/* --------------------------------------------------------------------- GC */

export type StoreGcErrorCode = "manifest-unreadable";

export class StoreGcError extends Error {
	readonly code: StoreGcErrorCode;
	readonly artifactName: string;

	constructor(code: StoreGcErrorCode, artifactName: string, options?: ErrorOptions) {
		super(`delta checkpoint ${artifactName} could not be opened; store cleanup refused`, options);
		this.name = "StoreGcError";
		this.code = code;
		this.artifactName = artifactName;
	}
}

export interface StoreGcPlan {
	readonly storeDirectory: string;
	readonly deltaCheckpoints: number;
	readonly referencedChunks: number;
	/** Chunk files no remaining delta checkpoint references. */
	readonly unreferenced: readonly StoreFile[];
	/** Temporary files left by an interrupted write (store and checkpoint directory). */
	readonly partials: readonly StoreFile[];
	readonly reclaimableBytes: number;
}

/** Reads only the 48-byte authenticated-at-open header to learn whether a file is a delta manifest. */
async function isDeltaManifestFile(file: string): Promise<boolean> {
	const handle = await open(file, "r");
	try {
		const header = new Uint8Array(ENVELOPE_HEADER_BYTES);
		const { bytesRead } = await handle.read(header, 0, header.byteLength, 0);
		if (bytesRead !== header.byteLength) return false;
		try {
			return decodeEnvelopeHeader(header).deltaManifest;
		} catch {
			return false;
		}
	} finally {
		await handle.close();
	}
}

/**
 * Dry-run plan for store GC. `openArtifact` opens one checkpoint file with
 * the password through the plain container (never the delta-aware wrapper)
 * and returns the authenticated manifest bytes.
 */
export async function planStoreGc(input: {
	readonly checkpointDirectory: string;
	readonly openArtifact: (file: string) => Promise<AuthenticatedPayload>;
}): Promise<StoreGcPlan> {
	const storeDirectory = storeDirectoryFor(input.checkpointDirectory);
	const referenced = new Set<string>();
	let deltaCheckpoints = 0;
	const checkpointPartials: StoreFile[] = [];
	for (const entry of await readdir(input.checkpointDirectory, { withFileTypes: true }).catch(() => [])) {
		if (!entry.isFile()) continue;
		const file = path.join(input.checkpointDirectory, entry.name);
		if (entry.name.includes(PARTIAL_SUFFIX)) {
			const stats = await lstat(file);
			if (stats.isFile()) checkpointPartials.push({ path: file, bytes: stats.size, id: undefined });
			continue;
		}
		if (!entry.name.endsWith(".sessionport")) continue;
		if (!(await isDeltaManifestFile(file))) continue;
		deltaCheckpoints += 1;
		let opened: AuthenticatedPayload;
		try {
			opened = await input.openArtifact(file);
		} catch (error) {
			throw new StoreGcError("manifest-unreadable", entry.name, { cause: error });
		}
		for (const id of referencedChunkIds(parseManifest(opened.bytes))) referenced.add(id);
	}
	const { chunks, partials } = await listStoreFiles(storeDirectory);
	const unreferenced = chunks.filter((chunk) => chunk.id !== undefined && !referenced.has(chunk.id));
	const allPartials = [...partials, ...checkpointPartials];
	const reclaimableBytes = [...unreferenced, ...allPartials].reduce((total, file) => total + file.bytes, 0);
	return { storeDirectory, deltaCheckpoints, referencedChunks: referenced.size, unreferenced, partials: allPartials, reclaimableBytes };
}
