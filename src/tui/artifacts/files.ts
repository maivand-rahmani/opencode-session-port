/**
 * Encrypted artifact filesystem adapter (Phase 4, non-visual lane; `fix-56`).
 *
 * Scope and boundaries:
 * - P-15 artifact-path policy only: the default checkpoint directory is
 *   `<projectDirectory>/.sessionport/`, default artifact filenames are
 *   timestamped and Windows-safe, an existing artifact is never overwritten
 *   (path resolution and exclusive creation both fail closed), and an explicit
 *   output path overrides the default with ordinary absolute/relative
 *   resolution. The timestamp format and the `.sessionport` filename extension
 *   are local implementation details — not a file-format, extension, or
 *   compatibility freeze (O-02 remains OPEN).
 * - Bytes only: `writeEncryptedArtifact` stores the already-sealed ciphertext
 *   `ByteSource` exactly as the crypto boundary produced it, and
 *   `readEncryptedArtifact` lazily streams the stored ciphertext back. This
 *   module has no crypto or password interface: it never encrypts, decrypts,
 *   authenticates, stages plaintext, or selects profiles/parameters/caps; its
 *   only temporary file holds ciphertext. Decryption/authentication stay in the crypto
 *   boundary (`openAndStage`).
 *
 * Filesystem behavior:
 * - `writeEncryptedArtifact` never writes the final name directly. It creates
 *   a same-directory temporary file `<final>.partial-<random>` with flag
 *   `"wx"`, streams the sealed ciphertext into it (each write awaited before
 *   the next chunk is pulled; partial writes looped to completion), fsyncs
 *   and closes it, re-reads it and compares length and SHA-256 with what was
 *   written, and only then publishes it under the final name with a hard link
 *   (atomic create-if-absent: an existing final name fails with `EEXIST` and
 *   is never replaced). Filesystems without hard links fall back to an
 *   exclusive copy (`COPYFILE_EXCL`, also create-if-absent) that is synced
 *   and read back; never to a rename. The directory is fsynced best-effort. The return value
 *   is the exact number of ciphertext bytes written.
 * - A crash or error at any point before the publish leaves no file under the
 *   final name. On an error the temporary file this call created is removed
 *   best-effort and the original error propagates unchanged; a temporary file
 *   left by a killed process holds only ciphertext and its name never ends
 *   in `.sessionport`, so discovery and cleanup never treat it as a
 *   checkpoint. Only sealed ciphertext ever reaches disk; no plaintext
 *   temporary file exists (A-03).
 * - `resolveCheckpointOutputPath` ensures the default `.sessionport/`
 *   directory exists (recursive mkdir) so the default path works on a fresh
 *   project; explicit override paths are resolved and collision-checked only
 *   (their parent directories are not created). The writer publishes at
 *   exactly the given path and never creates directories.
 * - Windows safety: the generated filename uses only `[A-Za-z0-9._-]` (no
 *   `:` from the UTC timestamp, no reserved device name), and drive-relative
 *   explicit paths (`C:foo`) fail closed instead of silently anchoring to the
 *   per-drive current directory.
 * - `resolveLatestCheckpointArtifact` implements the bare `/restore` default:
 *   a non-recursive, content-free scan of `<projectDirectory>/.sessionport/`
 *   (newest `mtimeMs` wins; an exact tie is broken by filename, descending
 *   code-unit order). It never creates, opens, or reads a file, excludes
 *   symlink/swapped entries, and refuses a non-regular `.sessionport` entry
 *   instead of traversing it.
 */

/// <reference types="node" />
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import * as path from "node:path";
import type { ByteSource } from "../../core/contracts/index.ts";

/* ------------------------------------------------------------------------- */
/* Errors                                                                    */
/* ------------------------------------------------------------------------- */

/** Stable machine-readable failure codes for artifact path/file handling. */
export type ArtifactFileErrorCode =
	/** The caller supplied an unusable path, timestamp, or option value. */
	| "invalid-request"
	/** The resolved output path already exists; nothing is overwritten. */
	| "path-exists"
	/** The written ciphertext did not read back with the same length and SHA-256; nothing was published. */
	| "verify-failed";

/**
 * Fail-closed artifact path/input error. Filesystem and source errors from an
 * in-progress write are never wrapped in this class: they propagate unchanged
 * so failure reporting stays truthful (only the resolver's early collision
 * check and caller-input validation use this type).
 */
export class ArtifactFileError extends Error {
	readonly code: ArtifactFileErrorCode;

	constructor(code: ArtifactFileErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ArtifactFileError";
		this.code = code;
	}
}

/* ------------------------------------------------------------------------- */
/* Path resolution (P-15)                                                    */
/* ------------------------------------------------------------------------- */

/** Default checkpoint directory name under the project directory (P-15). */
const CHECKPOINT_DIRECTORY_NAME = ".sessionport";

/**
 * Default filename shape. Prefix/extension and the UTC timestamp layout are
 * implementation details (P-15/O-08), not a format or compatibility claim.
 */
const CHECKPOINT_FILENAME_PREFIX = "checkpoint-";
const RECOVERY_FILENAME_PREFIX = "recovery-";
const CHECKPOINT_FILENAME_EXTENSION = ".sessionport";

/** Options for `resolveCheckpointOutputPath`. */
export interface ResolveCheckpointOutputPathOptions {
	/** Current project directory; the default checkpoint directory sits beneath it. */
	readonly projectDirectory: string;
	/**
	 * Explicit output-path override (P-15). Absolute paths stay absolute;
	 * relative paths resolve against `projectDirectory`. Omitted → default.
	 */
	readonly explicitPath?: string;
	/** Injectable current time for deterministic default filenames (tests). */
	readonly now?: Date;
}

/**
 * Resolves the exact artifact output path under the P-15 policy and fails
 * clearly (`ArtifactFileError`, code `path-exists`) when the path already
 * exists. The path is never auto-regenerated or suffixed.
 *
 * Default: `<projectDirectory>/.sessionport/checkpoint-<UTC timestamp>.sessionport`
 * (the directory is created if needed). Explicit override: normal absolute/
 * relative resolution only — no extension, timestamp, or safety rewriting.
 * The `.sessionport` extension and timestamp format are implementation
 * details, not compatibility claims.
 */
export async function resolveCheckpointOutputPath(options: ResolveCheckpointOutputPathOptions): Promise<string> {
	const input: unknown = options;
	if (typeof input !== "object" || input === null) {
		throw new ArtifactFileError("invalid-request", "resolveCheckpointOutputPath options must be an object");
	}
	const fields = input as {
		readonly projectDirectory?: unknown;
		readonly explicitPath?: unknown;
		readonly now?: unknown;
	};
	const projectDirectory = requireNonEmptyString(fields.projectDirectory, "projectDirectory");
	const now = fields.now;
	if (now !== undefined && (!(now instanceof Date) || Number.isNaN(now.getTime()))) {
		throw new ArtifactFileError("invalid-request", "now must be a valid Date when provided");
	}

	let resolved: string;
	const explicitPath = fields.explicitPath;
	if (explicitPath !== undefined) {
		const explicit = requireNonEmptyString(explicitPath, "explicitPath");
		rejectDriveRelativePath(explicit);
		resolved = path.isAbsolute(explicit) ? path.resolve(explicit) : path.resolve(projectDirectory, explicit);
	} else {
		const defaultDirectory = path.resolve(projectDirectory, CHECKPOINT_DIRECTORY_NAME);
		resolved = path.join(defaultDirectory, buildDefaultFilename(now ?? new Date()));
		// The default location must be usable on a fresh project; creating the
		// directory is idempotent and creates no file.
		await mkdir(defaultDirectory, { recursive: true });
	}

	await assertPathDoesNotExist(resolved);
	return resolved;
}

/**
 * UTC timestamp formatted with only Windows-safe characters (`:` replaced by
 * `-`, milliseconds included, `Z` suffix). Deterministic for an injected Date.
 */
function formatTimestamp(instant: Date): string {
	const pad = (value: number, width: number): string => String(value).padStart(width, "0");
	const date = `${pad(instant.getUTCFullYear(), 4)}-${pad(instant.getUTCMonth() + 1, 2)}-${pad(instant.getUTCDate(), 2)}`;
	const time = `${pad(instant.getUTCHours(), 2)}-${pad(instant.getUTCMinutes(), 2)}-${pad(instant.getUTCSeconds(), 2)}-${pad(instant.getUTCMilliseconds(), 3)}`;
	return `${date}T${time}Z`;
}

function buildDefaultFilename(instant: Date): string {
	return `${CHECKPOINT_FILENAME_PREFIX}${formatTimestamp(instant)}${CHECKPOINT_FILENAME_EXTENSION}`;
}

/** Options for `resolveRecoveryArtifactPath`. */
export interface ResolveRecoveryArtifactPathOptions {
	/** Current destination project directory; the recovery directory sits beneath it. */
	readonly projectDirectory: string;
	/** Injectable current time for deterministic filenames (tests). */
	readonly now?: Date;
	/** Injectable random suffix for deterministic filenames (tests); lowercase alphanumerics only. */
	readonly randomSuffix?: string;
}

/**
 * Resolves an exclusive path for one encrypted recovery artifact:
 * `<projectDirectory>/.sessionport/recovery-<UTC timestamp>-<random>.sessionport`.
 *
 * The name never starts with `checkpoint-`, so the bare `/restore` latest
 * checkpoint selector cannot confuse a recovery backup with a user checkpoint
 * (the selector also excludes the `recovery-` prefix explicitly). The
 * `.sessionport` directory is created if needed; an existing path is refused.
 * The caller's `writeEncryptedArtifact` remains the authoritative `"wx"`
 * overwrite guard. No plaintext file or temporary file is created here.
 */
export async function resolveRecoveryArtifactPath(options: ResolveRecoveryArtifactPathOptions): Promise<string> {
	const input: unknown = options;
	if (typeof input !== "object" || input === null) {
		throw new ArtifactFileError("invalid-request", "resolveRecoveryArtifactPath options must be an object");
	}
	const fields = input as {
		readonly projectDirectory?: unknown;
		readonly now?: unknown;
		readonly randomSuffix?: unknown;
	};
	const projectDirectory = requireNonEmptyString(fields.projectDirectory, "projectDirectory");
	const now = fields.now;
	if (now !== undefined && (!(now instanceof Date) || Number.isNaN(now.getTime()))) {
		throw new ArtifactFileError("invalid-request", "now must be a valid Date when provided");
	}
	const randomSuffix = fields.randomSuffix;
	if (
		randomSuffix !== undefined &&
		(typeof randomSuffix !== "string" || !/^[a-z0-9]+$/.test(randomSuffix))
	) {
		throw new ArtifactFileError("invalid-request", "randomSuffix must be lowercase alphanumeric when provided");
	}

	const directory = path.resolve(projectDirectory, CHECKPOINT_DIRECTORY_NAME);
	await mkdir(directory, { recursive: true });
	const suffix = randomSuffix ?? randomBytes(8).toString("hex");
	const resolved = path.join(
		directory,
		`${RECOVERY_FILENAME_PREFIX}${formatTimestamp(now ?? new Date())}-${suffix}${CHECKPOINT_FILENAME_EXTENSION}`,
	);
	await assertPathDoesNotExist(resolved);
	return resolved;
}

/**
 * Fails closed on Windows drive-relative paths (`C:foo`): they are neither
 * absolute nor project-relative, and ordinary resolution would silently
 * anchor them to the per-drive current directory.
 */
function rejectDriveRelativePath(explicitPath: string): void {
	if (process.platform === "win32" && !path.isAbsolute(explicitPath) && path.win32.parse(explicitPath).root.length > 0) {
		throw new ArtifactFileError(
			"invalid-request",
			`explicitPath must be absolute or relative to projectDirectory (drive-relative paths are not supported): ${explicitPath}`,
		);
	}
}

/** Rejects (code `path-exists`) when any directory entry exists at `candidate`. */
async function assertPathDoesNotExist(candidate: string): Promise<void> {
	try {
		// lstat: a dangling symlink is still an existing entry and must not be overwritten.
		await lstat(candidate);
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) return;
		throw error;
	}
	throw new ArtifactFileError("path-exists", `Refusing to overwrite an existing artifact: ${candidate}`);
}

function isErrnoCode(value: unknown, code: string): boolean {
	return typeof value === "object" && value !== null && (value as { readonly code?: unknown }).code === code;
}

/* ------------------------------------------------------------------------- */
/* Latest-checkpoint discovery (bare `/restore`)                             */
/* ------------------------------------------------------------------------- */

/** Options for `resolveLatestCheckpointArtifact`. */
export interface ResolveLatestCheckpointArtifactOptions {
	/** Current project directory; the default checkpoint directory sits beneath it. */
	readonly projectDirectory: string;
}

/** One `.sessionport` checkpoint candidate discovered by the cleanup scan. */
interface CheckpointCandidate {
	readonly name: string;
	readonly path: string;
	readonly mtimeMs: number;
}

/** Preview of the default-directory cleanup; nothing is deleted by this plan. */
export interface CheckpointCleanupPlan {
	/** The project's `.sessionport` directory, whether or not it exists. */
	readonly directory: string;
	/** Newest checkpoint that cleanup would keep, if any. */
	readonly latest: string | undefined;
	/** Older checkpoint files cleanup would delete; newest-first order. */
	readonly older: readonly string[];
}

/**
 * Resolves and validates `<projectDirectory>/.sessionport` for scanning.
 * Returns `undefined` when the directory does not exist; refuses a symlinked,
 * junction, or non-directory entry.
 */
async function resolveCheckpointScanDirectory(projectDirectory: string): Promise<string | undefined> {
	const directory = path.resolve(projectDirectory, CHECKPOINT_DIRECTORY_NAME);
	let directoryStats;
	try {
		// lstat: a symlinked/junction directory is never followed or traversed.
		directoryStats = await lstat(directory);
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) return undefined;
		throw error;
	}
	if (directoryStats.isSymbolicLink() || !directoryStats.isDirectory()) {
		throw new ArtifactFileError(
			"invalid-request",
			"The project's .sessionport checkpoint location is not a regular directory; refusing to scan it",
		);
	}
	return directory;
}

/**
 * Scans one validated `.sessionport` directory for checkpoint candidates.
 * Recovery backups and non-`.sessionport` entries are excluded; each entry is
 * re-checked with `lstat` so symlinks and swapped entries are never selected.
 */
async function scanCheckpointCandidates(directory: string): Promise<CheckpointCandidate[]> {
	const candidates: CheckpointCandidate[] = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		if (!entry.name.endsWith(CHECKPOINT_FILENAME_EXTENSION)) continue;
		// Recovery backups are restore artifacts, not user checkpoints.
		if (entry.name.startsWith(RECOVERY_FILENAME_PREFIX)) continue;
		if (entry.isDirectory() || entry.isSymbolicLink()) continue;
		let candidateStats;
		try {
			// Re-check after readdir: the entry may have been swapped for a
			// symlink or a different object between the two calls.
			candidateStats = await lstat(path.join(directory, entry.name));
		} catch (error) {
			if (isErrnoCode(error, "ENOENT")) continue;
			throw error;
		}
		if (!candidateStats.isFile()) continue;
		const mtimeMs = candidateStats.mtimeMs;
		if (!Number.isFinite(mtimeMs)) continue;
		candidates.push({ name: entry.name, path: path.join(directory, entry.name), mtimeMs });
	}
	return candidates;
}

/** Newest-first, deterministic order shared by latest selection and cleanup. */
function newestFirst(a: CheckpointCandidate, b: CheckpointCandidate): number {
	if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
	if (a.name === b.name) return 0;
	return a.name > b.name ? -1 : 1;
}

/**
 * Resolves the newest default checkpoint artifact under
 * `<projectDirectory>/.sessionport/`, or `undefined` when that directory is
 * missing or contains no candidate. Selection is non-recursive and
 * content-free: only entries whose name ends in the exact `.sessionport`
 * suffix are considered (no prefix required), a candidate must be a regular
 * file by `lstat` at selection time (symlinks and entries swapped after
 * `readdir` are excluded), and only finite modification times qualify. The
 * newest `mtimeMs` wins; an exact tie is broken by filename, descending
 * UTF-16 code-unit order (deterministic, never locale-dependent). Nothing is
 * created, opened, or read.
 *
 * Fail-closed behavior: a `.sessionport` entry that is not a regular
 * directory (symlink/junction/file) is refused, not traversed. A missing
 * directory, an empty directory, or a scan with no candidate resolves
 * `undefined`; every other filesystem error (for example permissions)
 * propagates unchanged to the caller's sanitized failure reporting. A
 * candidate that disappears during the scan (ENOENT) is skipped; unrelated
 * errors are never suppressed. This is a best-effort local discovery helper:
 * it does not promise race-freedom against a malicious filesystem writer
 * beyond the `lstat` re-check and the existing read safeguards.
 */
export async function resolveLatestCheckpointArtifact(
	options: ResolveLatestCheckpointArtifactOptions,
): Promise<string | undefined> {
	const input: unknown = options;
	if (typeof input !== "object" || input === null) {
		throw new ArtifactFileError("invalid-request", "resolveLatestCheckpointArtifact options must be an object");
	}
	const projectDirectory = requireNonEmptyString(
		(input as { readonly projectDirectory?: unknown }).projectDirectory,
		"projectDirectory",
	);

	const directory = await resolveCheckpointScanDirectory(projectDirectory);
	if (directory === undefined) return undefined;
	const candidates = (await scanCheckpointCandidates(directory)).sort(newestFirst);
	return candidates[0]?.path;
}

/**
 * Plans deletion of older default checkpoint artifacts. Scans the same
 * `<projectDirectory>/.sessionport` directory as bare `/restore`, excludes
 * recovery backups, symlinks, directories, and non-`.sessionport` entries,
 * keeps the newest checkpoint, and returns the rest newest-first. This function
 * only reads metadata: it never opens, reads, writes, or deletes a file.
 */
export async function planCheckpointCleanup(
	options: ResolveLatestCheckpointArtifactOptions,
): Promise<CheckpointCleanupPlan> {
	const input: unknown = options;
	if (typeof input !== "object" || input === null) {
		throw new ArtifactFileError("invalid-request", "planCheckpointCleanup options must be an object");
	}
	const projectDirectory = requireNonEmptyString(
		(input as { readonly projectDirectory?: unknown }).projectDirectory,
		"projectDirectory",
	);
	const directory = path.resolve(projectDirectory, CHECKPOINT_DIRECTORY_NAME);
	const scanDirectory = await resolveCheckpointScanDirectory(projectDirectory);
	if (scanDirectory === undefined) return { directory, latest: undefined, older: [] };
	const candidates = (await scanCheckpointCandidates(scanDirectory)).sort(newestFirst);
	return {
		directory,
		latest: candidates[0]?.path,
		older: candidates.slice(1).map((candidate) => candidate.path),
	};
}

/**
 * Deletes exactly the provided older checkpoint paths. Each path must be a
 * regular, non-symlink `.sessionport` file directly inside a `.sessionport`
 * directory; recovery backups and anything else are skipped. A path that
 * disappears is skipped; every other filesystem error propagates unchanged.
 * Returns the number of files actually unlinked.
 */
export async function deleteCheckpointArtifacts(paths: readonly string[]): Promise<number> {
	if (!Array.isArray(paths)) {
		throw new ArtifactFileError("invalid-request", "deleteCheckpointArtifacts paths must be an array");
	}
	let deleted = 0;
	for (const rawPath of paths) {
		const candidate = requireNonEmptyString(rawPath, "checkpoint path");
		const name = path.basename(candidate);
		if (!name.endsWith(CHECKPOINT_FILENAME_EXTENSION)) continue;
		if (name.startsWith(RECOVERY_FILENAME_PREFIX)) continue;
		if (path.basename(path.dirname(candidate)) !== CHECKPOINT_DIRECTORY_NAME) continue;
		let candidateStats;
		try {
			candidateStats = await lstat(candidate);
		} catch (error) {
			if (isErrnoCode(error, "ENOENT")) continue;
			throw error;
		}
		if (candidateStats.isSymbolicLink() || !candidateStats.isFile()) continue;
		try {
			await unlink(candidate);
			deleted += 1;
		} catch (error) {
			if (isErrnoCode(error, "ENOENT")) continue;
			throw error;
		}
	}
	return deleted;
}

/* ------------------------------------------------------------------------- */
/* Exclusive write / lazy read                                               */
/* ------------------------------------------------------------------------- */

/** Streaming read chunk size; a fixed buffer, not a policy cap (O-03 OPEN). */
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Writes the provided already-sealed bytes directly to `targetPath` as an
 * exclusive new file (`"wx"`) and resolves with the exact number of bytes
 * written. Never overwrites an existing path, never creates a temp file, and
 * never accepts crypto/password material.
 *
 * Backpressure: each `FileHandle.write` is awaited before the next source
 * chunk is pulled, and partial writes are looped to completion. On any error
 * after the exclusive open, only the partial file this call created is
 * removed (best-effort); the original error propagates unchanged. The parent
 * directory must already exist (use `resolveCheckpointOutputPath` for the
 * default location).
 */
export async function writeEncryptedArtifact(targetPath: string, source: ByteSource): Promise<number> {
	const pathString = requireNonEmptyString(targetPath, "path");
	// Early clear failure; the no-clobber publish below stays authoritative.
	if (await pathExists(pathString)) {
		throw Object.assign(new Error(`EEXIST: artifact already exists, refusing to overwrite: ${pathString}`), {
			code: "EEXIST",
		});
	}
	// Ciphertext is written to a same-directory temporary name first, so the
	// final name only ever appears complete. The temporary name never ends in
	// `.sessionport`, so discovery and cleanup scans never treat it as a
	// checkpoint. Only sealed ciphertext is ever written (never plaintext).
	const temporaryPath = `${pathString}${PARTIAL_SUFFIX}${randomBytes(6).toString("hex")}`;
	const handle = await open(temporaryPath, "wx");
	let closed = false;
	let published = false;
	try {
		const digest = createHash("sha256");
		let totalBytes = 0;
		for await (const chunk of source) {
			if (chunk.byteLength === 0) continue;
			let offset = 0;
			while (offset < chunk.byteLength) {
				const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset, null);
				if (bytesWritten < 1) {
					throw new Error(`artifact write made no progress at byte ${totalBytes + offset}`);
				}
				offset += bytesWritten;
			}
			digest.update(chunk);
			totalBytes += offset;
		}
		await handle.sync();
		await handle.close();
		closed = true;
		const writtenDigest = digest.digest();
		await verifyWrittenArtifact(temporaryPath, totalBytes, writtenDigest);
		await publishWithoutOverwrite(temporaryPath, pathString, totalBytes, writtenDigest);
		published = true;
		await syncDirectoryBestEffort(path.dirname(pathString));
		return totalBytes;
	} catch (error) {
		if (!closed) {
			try {
				await handle.close();
			} catch {
				// Best-effort only; the original error below is authoritative.
			}
		}
		if (!published) {
			try {
				// Only the temporary file this call created (exclusive open succeeded).
				await unlink(temporaryPath);
			} catch {
				// Best-effort only; cleanup failures must never replace the original error.
			}
		}
		throw error;
	}
}

/** Suffix of the same-directory temporary file used by `writeEncryptedArtifact`. */
export const PARTIAL_SUFFIX = ".partial-";

/**
 * Re-reads the closed temporary file and compares its length and SHA-256 with
 * what was handed to `write`. A mismatch (short write, storage corruption,
 * a file swapped underneath) fails with `ArtifactFileError("verify-failed")`
 * and nothing is published.
 */
async function verifyWrittenArtifact(temporaryPath: string, expectedBytes: number, expectedDigest: Buffer): Promise<void> {
	const digest = createHash("sha256");
	let readBytes = 0;
	for await (const chunk of readEncryptedArtifact(temporaryPath)) {
		digest.update(chunk);
		readBytes += chunk.byteLength;
	}
	if (readBytes !== expectedBytes || !digest.digest().equals(expectedDigest)) {
		throw new ArtifactFileError(
			"verify-failed",
			"The written checkpoint did not read back identically; nothing was published",
		);
	}
}

/**
 * Publishes the verified temporary file at `finalPath` without ever
 * replacing an existing file. A hard link is an atomic create-if-absent
 * (`EEXIST` when the name is taken); the temporary name is then removed.
 * Filesystems without hard links fall back to an exclusive copy
 * (`COPYFILE_EXCL`, also create-if-absent), which is then synced and read
 * back. A copy that fails its read-back is removed, because this call
 * created that name itself; it is never a rename, which could replace a file
 * another writer created in the meantime.
 */
async function publishWithoutOverwrite(
	temporaryPath: string,
	finalPath: string,
	expectedBytes: number,
	expectedDigest: Buffer,
): Promise<void> {
	try {
		await link(temporaryPath, finalPath);
	} catch (error) {
		if (isErrnoCode(error, "EEXIST")) throw error;
		if (!isErrnoCode(error, "EPERM") && !isErrnoCode(error, "ENOTSUP") && !isErrnoCode(error, "EXDEV") && !isErrnoCode(error, "ENOSYS")) {
			throw error;
		}
		await publishByExclusiveCopy(temporaryPath, finalPath, expectedBytes, expectedDigest);
		return;
	}
	await removeTemporaryBestEffort(temporaryPath);
}

async function publishByExclusiveCopy(
	temporaryPath: string,
	finalPath: string,
	expectedBytes: number,
	expectedDigest: Buffer,
): Promise<void> {
	await copyFile(temporaryPath, finalPath, fsConstants.COPYFILE_EXCL);
	try {
		const handle = await open(finalPath, "r+");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
		await verifyWrittenArtifact(finalPath, expectedBytes, expectedDigest);
	} catch (error) {
		// COPYFILE_EXCL succeeded, so this call created `finalPath`; removing
		// its own unverified copy cannot touch another writer's checkpoint.
		await unlink(finalPath).catch(() => {});
		throw error;
	}
	await removeTemporaryBestEffort(temporaryPath);
}

async function removeTemporaryBestEffort(temporaryPath: string): Promise<void> {
	try {
		await unlink(temporaryPath);
	} catch {
		// The checkpoint is already complete under its final name; a leftover
		// temporary file is harmless and is never treated as a checkpoint.
	}
}

/** fsyncs a directory so the new name is durable; unsupported platforms (Windows) skip it. */
async function syncDirectoryBestEffort(directory: string): Promise<void> {
	let directoryHandle;
	try {
		directoryHandle = await open(directory, "r");
		await directoryHandle.sync();
	} catch {
		// Opening or syncing a directory is not supported everywhere.
	} finally {
		await directoryHandle?.close().catch(() => {});
	}
}

async function pathExists(candidate: string): Promise<boolean> {
	try {
		await lstat(candidate);
		return true;
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) return false;
		throw error;
	}
}

/**
 * Lazily streams the stored ciphertext bytes from `targetPath` as fresh
 * chunks. The file is opened only when iteration starts; this function
 * performs no decryption, authentication, plaintext staging, or file
 * creation/deletion. Read and open errors propagate unchanged.
 */
export function readEncryptedArtifact(targetPath: string): ByteSource {
	const pathString = requireNonEmptyString(targetPath, "path");
	return {
		async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
			const handle = await open(pathString, "r");
			try {
				for (;;) {
					const chunk = new Uint8Array(READ_CHUNK_BYTES);
					const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null);
					if (bytesRead === 0) return;
					yield bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead);
				}
			} finally {
				await handle.close();
			}
		},
	};
}

/* ------------------------------------------------------------------------- */
/* Small validation helpers                                                  */
/* ------------------------------------------------------------------------- */

function requireNonEmptyString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new ArtifactFileError("invalid-request", `${label} must be a non-empty string`);
	}
	return value;
}
