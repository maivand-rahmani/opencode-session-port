/**
 * Format v2 delta store on disk: `<project>/.sessionport/store/`.
 *
 *   store/STORE                      plaintext header: salt, KDF profile, key check
 *   store/chunks/<id[0..2]>/<id>.chunk   one encrypted chunk (see core/store/delta.ts)
 *
 * Every chunk is written with the same atomic writer as checkpoints
 * (temporary name, fsync, read-back SHA-256, no-overwrite publish), so a
 * crash leaves no file under a chunk's final name. A chunk is content
 * addressed: when its file already exists, it is not written again. Nothing
 * here decrypts, and nothing here deletes except `deleteStoreFiles`, which
 * only accepts paths that a GC plan produced and re-checks each one.
 * Symlinked or non-regular entries are never followed or deleted.
 */
/// <reference types="node" />
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import * as path from "node:path";
import { decodeStoreHeader, DeltaStoreError, encodeStoreHeader, type StoreHeader } from "../../core/store/delta.ts";
import { PARTIAL_SUFFIX, writeEncryptedArtifact } from "./files.ts";

export const STORE_DIRECTORY_NAME = "store";
const HEADER_NAME = "STORE";
const CHUNKS_DIRECTORY = "chunks";
const CHUNK_SUFFIX = ".chunk";
const CHUNK_FILE_PATTERN = /^[0-9a-f]{64}\.chunk$/;

const isErrno = (error: unknown, code: string) =>
	typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;

async function* single(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
	yield bytes;
}

/** `<checkpointDirectory>/store`. */
export function storeDirectoryFor(checkpointDirectory: string): string {
	return path.join(checkpointDirectory, STORE_DIRECTORY_NAME);
}

export function chunkPath(storeDirectory: string, id: string): string {
	return path.join(storeDirectory, CHUNKS_DIRECTORY, id.slice(0, 2), `${id}${CHUNK_SUFFIX}`);
}

async function requireRegularDirectoryOrAbsent(directory: string): Promise<boolean> {
	try {
		const stats = await lstat(directory);
		if (stats.isSymbolicLink() || !stats.isDirectory()) {
			throw new DeltaStoreError("invalid-store-header", "the checkpoint store location is not a regular directory");
		}
		return true;
	} catch (error) {
		if (isErrno(error, "ENOENT")) return false;
		throw error;
	}
}

/** Reads the store header, or `undefined` when the store does not exist yet. */
export async function readStoreHeader(storeDirectory: string): Promise<StoreHeader | undefined> {
	if (!(await requireRegularDirectoryOrAbsent(storeDirectory))) return undefined;
	const headerPath = path.join(storeDirectory, HEADER_NAME);
	let stats;
	try {
		stats = await lstat(headerPath);
	} catch (error) {
		if (isErrno(error, "ENOENT")) return undefined;
		throw error;
	}
	if (!stats.isFile()) throw new DeltaStoreError("invalid-store-header", "the checkpoint store header is not a regular file");
	return decodeStoreHeader(new Uint8Array(await readFile(headerPath)));
}

/**
 * Creates the store header if absent and returns the header in force. When
 * another writer created it first, theirs is returned (the caller then checks
 * the password against it).
 */
export async function ensureStoreHeader(storeDirectory: string, header: StoreHeader): Promise<StoreHeader> {
	const existing = await readStoreHeader(storeDirectory);
	if (existing !== undefined) return existing;
	await mkdir(path.join(storeDirectory, CHUNKS_DIRECTORY), { recursive: true });
	try {
		await writeEncryptedArtifact(path.join(storeDirectory, HEADER_NAME), single(encodeStoreHeader(header)));
		return header;
	} catch (error) {
		if (!isErrno(error, "EEXIST")) throw error;
		const raced = await readStoreHeader(storeDirectory);
		if (raced === undefined) throw error;
		return raced;
	}
}

/** True when a regular file already holds chunk `id` (content addressed: same id, same content). */
export async function chunkExists(storeDirectory: string, id: string): Promise<boolean> {
	try {
		const stats = await lstat(chunkPath(storeDirectory, id));
		if (stats.isFile()) return true;
		throw new DeltaStoreError("chunk-invalid", "a chunk path is occupied by something that is not a regular file");
	} catch (error) {
		if (isErrno(error, "ENOENT")) return false;
		throw error;
	}
}

/** Writes one sealed chunk unless a file with its id already exists. Returns bytes written (0 when present). */
export async function writeChunkIfAbsent(storeDirectory: string, id: string, sealed: Uint8Array): Promise<number> {
	const target = chunkPath(storeDirectory, id);
	try {
		const stats = await lstat(target);
		if (stats.isFile()) return 0;
		throw new DeltaStoreError("chunk-invalid", "a chunk path is occupied by something that is not a regular file");
	} catch (error) {
		if (!isErrno(error, "ENOENT")) throw error;
	}
	await mkdir(path.dirname(target), { recursive: true });
	try {
		return await writeEncryptedArtifact(target, single(sealed));
	} catch (error) {
		if (isErrno(error, "EEXIST")) return 0;
		throw error;
	}
}

/** Reads one chunk's ciphertext; a missing chunk fails with `chunk-missing`. */
export async function readChunkBytes(storeDirectory: string, id: string): Promise<Uint8Array> {
	const target = chunkPath(storeDirectory, id);
	let stats;
	try {
		stats = await lstat(target);
	} catch (error) {
		if (isErrno(error, "ENOENT")) {
			throw new DeltaStoreError("chunk-missing", `the checkpoint store is missing chunk ${id.slice(0, 12)}…`);
		}
		throw error;
	}
	if (!stats.isFile()) throw new DeltaStoreError("chunk-invalid", `chunk ${id.slice(0, 12)}… is not a regular file`);
	return new Uint8Array(await readFile(target));
}

export interface StoreFile {
	readonly path: string;
	readonly bytes: number;
	/** Chunk id for chunk files; undefined for leftover temporary files. */
	readonly id: string | undefined;
}

/** Lists chunk files and leftover temporary files of a killed writer. Never follows links. */
export async function listStoreFiles(storeDirectory: string): Promise<{ chunks: StoreFile[]; partials: StoreFile[] }> {
	const chunks: StoreFile[] = [];
	const partials: StoreFile[] = [];
	if (!(await requireRegularDirectoryOrAbsent(storeDirectory))) return { chunks, partials };
	const scanFile = async (directory: string, name: string) => {
		const full = path.join(directory, name);
		const stats = await lstat(full);
		if (!stats.isFile()) return;
		if (CHUNK_FILE_PATTERN.test(name) && path.basename(directory) === name.slice(0, 2)) {
			chunks.push({ path: full, bytes: stats.size, id: name.slice(0, 64) });
		} else if (name.includes(PARTIAL_SUFFIX)) {
			partials.push({ path: full, bytes: stats.size, id: undefined });
		}
	};
	for (const entry of await readdir(storeDirectory, { withFileTypes: true })) {
		if (entry.isFile()) await scanFile(storeDirectory, entry.name);
	}
	const chunkRoot = path.join(storeDirectory, CHUNKS_DIRECTORY);
	if (!(await requireRegularDirectoryOrAbsent(chunkRoot))) return { chunks, partials };
	for (const prefix of await readdir(chunkRoot, { withFileTypes: true })) {
		if (!prefix.isDirectory() || !/^[0-9a-f]{2}$/.test(prefix.name)) continue;
		const prefixDirectory = path.join(chunkRoot, prefix.name);
		for (const entry of await readdir(prefixDirectory, { withFileTypes: true })) {
			if (entry.isFile()) await scanFile(prefixDirectory, entry.name);
		}
	}
	return { chunks, partials };
}

/**
 * Deletes store files from a GC plan. Each path must sit inside
 * `storeDirectory` and be a chunk file or a temporary file by name, and is
 * re-checked as a regular file just before removal. Returns the count removed.
 */
export async function deleteStoreFiles(storeDirectory: string, paths: readonly string[]): Promise<number> {
	const root = path.resolve(storeDirectory) + path.sep;
	let deleted = 0;
	for (const candidate of paths) {
		const resolved = path.resolve(candidate);
		const name = path.basename(resolved);
		if (!resolved.startsWith(root)) continue;
		if (!CHUNK_FILE_PATTERN.test(name) && !name.includes(PARTIAL_SUFFIX)) continue;
		let stats;
		try {
			stats = await lstat(resolved);
		} catch (error) {
			if (isErrno(error, "ENOENT")) continue;
			throw error;
		}
		if (!stats.isFile()) continue;
		try {
			await unlink(resolved);
			deleted += 1;
		} catch (error) {
			if (!isErrno(error, "ENOENT")) throw error;
		}
	}
	return deleted;
}

/* ------------------------------------------------------------ store lock */

const LOCK_NAME = "LOCK";
/** A lock file that never got its content (a crash mid-create) is stale after this long. */
const UNREADABLE_LOCK_STALE_MS = 60_000;

export type StoreLockPurpose = "checkpoint" | "cleanup";

interface StoreLockRecord {
	readonly pid: number;
	readonly host: string;
	readonly purpose: StoreLockPurpose;
	readonly token: string;
}

/**
 * Cross-process store lock (2026-12-20, review of pull request #1). A delta
 * checkpoint holds it from its first chunk write until its manifest is
 * published, and store cleanup holds it from planning until deletion, so
 * cleanup never sees a writer's chunks before their manifest exists.
 *
 * The lock is `<store>/LOCK`, created with `wx` (create-if-absent). A lock
 * whose process is gone on this machine is stale and is replaced once; a
 * lock held by a live process, or by another machine, fails with
 * `DeltaStoreError("store-busy")`. Returns the release function, which
 * removes the lock only while it still holds this call's token.
 */
export async function acquireStoreLock(storeDirectory: string, purpose: StoreLockPurpose): Promise<() => Promise<void>> {
	await mkdir(storeDirectory, { recursive: true });
	const lockPath = path.join(storeDirectory, LOCK_NAME);
	const record: StoreLockRecord = { pid: process.pid, host: hostname(), purpose, token: randomBytes(16).toString("hex") };
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			const handle = await open(lockPath, "wx");
			try {
				await handle.writeFile(JSON.stringify(record));
				await handle.sync();
			} finally {
				await handle.close();
			}
			return async () => {
				const current = await readLock(lockPath);
				if (current !== undefined && current !== "unreadable" && current.token === record.token) {
					await unlink(lockPath).catch(() => {});
				}
			};
		} catch (error) {
			if (!isErrno(error, "EEXIST")) throw error;
			if (attempt === 0 && (await removeIfStale(lockPath))) continue;
			throw new DeltaStoreError("store-busy", "another checkpoint or store cleanup holds the store lock");
		}
	}
	throw new DeltaStoreError("store-busy", "another checkpoint or store cleanup holds the store lock");
}

async function readLock(lockPath: string): Promise<StoreLockRecord | "unreadable" | undefined> {
	let text: string;
	try {
		text = await readFile(lockPath, "utf8");
	} catch (error) {
		if (isErrno(error, "ENOENT")) return undefined;
		throw error;
	}
	try {
		const parsed = JSON.parse(text) as Partial<StoreLockRecord>;
		if (
			typeof parsed.pid === "number" &&
			typeof parsed.host === "string" &&
			typeof parsed.token === "string" &&
			(parsed.purpose === "checkpoint" || parsed.purpose === "cleanup")
		) {
			return parsed as StoreLockRecord;
		}
	} catch {
		// Fall through: an empty or partly written lock.
	}
	return "unreadable";
}

/** Removes a lock left by a process that no longer runs on this machine. Never removes a live holder's lock. */
async function removeIfStale(lockPath: string): Promise<boolean> {
	const current = await readLock(lockPath);
	if (current === undefined) return true;
	if (current === "unreadable") {
		const stats = await lstat(lockPath).catch(() => undefined);
		if (stats === undefined) return true;
		if (Date.now() - stats.mtimeMs < UNREADABLE_LOCK_STALE_MS) return false;
	} else {
		if (current.host !== hostname()) return false;
		if (processIsAlive(current.pid)) return false;
	}
	const again = await readLock(lockPath);
	const unchanged =
		again === current || (again !== undefined && again !== "unreadable" && current !== "unreadable" && again.token === current.token);
	if (!unchanged) return false;
	await unlink(lockPath).catch((error: unknown) => {
		if (!isErrno(error, "ENOENT")) throw error;
	});
	return true;
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to someone else.
		return !isErrno(error, "ESRCH");
	}
}
