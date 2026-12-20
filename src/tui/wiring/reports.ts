/**
 * Sanitized SessionPort command reports (Phase 2 wiring; O-15/OQ-15).
 *
 * Every function here returns a fixed, generic notification object; raw host
 * or exception text is NEVER interpolated. Classification uses stable error
 * classes/codes only, never message text, so a failure report cannot leak
 * session IDs, paths, host internals, or password material. Checkpoint
 * collection failures, restore collection failures, restore plan failures, and
 * crypto container failures additionally append a fixed human reason and the
 * exact machine code, but only for `SessionCollectionError`/`RestorePlanError`/
 * `CryptoContainerError` codes on explicit allowlists; unknown or forged codes
 * keep the generic text. Raw filesystem error codes are mapped to fixed copy
 * and are never echoed, and memory-exhaustion `RangeError`s get a fixed
 * resource category. Exact user-facing copy remains OPEN (OQ-15); these
 * strings are the wiring lane's generic sanitized categories.
 *
 * Truthful-outcome rules:
 * - Checkpoint success is reported only for a `written` outcome with the
 *   artifact path, encrypted byte count, and session count. When the
 *   checkpoint-only retention policy supplied a summary, one fixed sentence
 *   additionally reports the kept/excluded project-session counts so the user
 *   knows older subagent sessions are deliberately absent from the artifact.
 * - Restore success is reported only for a non-empty execution result with at
 *   least one imported session and no failed/blocked/not-attempted entries; an
 *   empty artifact, cancel, capability absence, authentication failure, and
 *   every error are reported as non-success.
 * - A completed non-empty restore execution is presented through the
 *   designer-owned keyboard-navigable report dialog using
 *   `mapRestoreExecutionToReportPresentation` (aggregate counts plus one
 *   navigable entry per session: source ID, planner classification, skip
 *   reason when present, and execution status). `reportRestoreExecution`
 *   remains the truthful empty-result notification, and
 *   `reportRestoreExecutionFallback` is the bounded aggregate-only notification
 *   used when that dialog cannot be displayed; partial progress states
 *   explicitly that there is no atomic rollback.
 */

import { ArtifactFileError } from "../artifacts/files.ts";
import { CheckpointPreflightError } from "../orchestration/checkpoint-preflight.ts";
import { DeltaStoreError } from "../../core/store/delta.ts";
import { HostAdapterError, ProjectDestinationError } from "../adapters/index.ts";
import { LocationResolutionError } from "../adapters/location-resolver.ts";
import { CryptoContainerError, type CryptoErrorCode } from "../../core/crypto/errors.ts";
import { RestorePlanError, type RestorePlanErrorCode } from "../../core/restore/planner.ts";
import { SessionCollectionError, type SessionCollectionErrorCode } from "../../core/sessions/index.ts";
import { RESTORE_PASSWORD_ATTEMPT_LIMIT } from "../orchestration/index.ts";
import type { RestoreReplacementReport } from "../orchestration/index.ts";
import type { CheckpointOutcome, RestoreExecutionResult } from "../orchestration/index.ts";
import type {
	RestoreReportPresentationModel,
	RestoreReportSession,
} from "../ui/restore-report-flow.ts";

/* ------------------------------------------------------------------------- */
/* Notification shape                                                        */
/* ------------------------------------------------------------------------- */

/** Host toast variants (mirrors `Plugin.Context["ui"]["toast"]`). */
export type SessionPortNotificationVariant = "info" | "success" | "warning" | "error";

/** One sanitized user-facing notification; `message` never contains raw error text. */
export interface SessionPortNotification {
	readonly title: string;
	readonly message: string;
	readonly variant: SessionPortNotificationVariant;
}

/* ------------------------------------------------------------------------- */
/* Checkpoint reports                                                        */
/* ------------------------------------------------------------------------- */

/**
 * Adapter-supplied retention facts for a written checkpoint: the configured
 * retention mode, total project sessions, how many were kept, how many older
 * subagent sessions were excluded by the checkpoint-only retention policy, and
 * the configured subagent limit. All counts are numbers produced by our own
 * adapter, never raw error text; `mode` is a fixed union, never host text.
 */
export interface CheckpointRetentionSummary {
	readonly mode: "latest" | "since-compaction" | "all" | "roots";
	readonly projectSessionCount: number;
	readonly keptSessionCount: number;
	readonly excludedSessionCount: number;
	readonly keptRootCount: number;
	readonly maxSubagentSessions: number | null;
	readonly maxRootSessions: number | null;
}

/**
 * Reports one completed checkpoint outcome with its raw path/size/count facts.
 * When a retention summary is supplied for a `written` outcome, one fixed,
 * mode-named sentence truthfully states whether older subagent sessions were
 * excluded; the other outcomes ignore it because retention does not apply.
 */
export function reportCheckpointOutcome(
	outcome: CheckpointOutcome,
	retention?: CheckpointRetentionSummary,
): SessionPortNotification {
	switch (outcome.status) {
		case "no-sessions":
			return {
				title: "Checkpoint not created",
				message: "No sessions were found for this project, so no checkpoint was created.",
				variant: "warning",
			};
		case "canceled":
			return {
				title: "Checkpoint canceled",
				message: "The password prompt was canceled; no artifact was written.",
				variant: "info",
			};
		case "written": {
			const message =
				`Saved ${countSessions(outcome.sessionCount)} to ${outcome.artifactPath}` +
				(outcome.format === "delta" ? "." : ` (${formatSize(outcome.encryptedBytes)}).`) +
				formatSentence(outcome) +
				compactSentence(outcome);
			return {
				title: "Checkpoint created",
				message: retention === undefined ? message : message + retentionSentence(retention),
				variant: "success",
			};
		}
	}
}

/** Compact checkpoint sentence: says plainly what a restore will not bring back. */
function compactSentence(outcome: Extract<CheckpointOutcome, { status: "written" }>): string {
	if (outcome.compact === undefined) return "";
	const { reasoningItemsDropped, messagesChanged } = outcome.compact;
	return (
		` Compact: ${reasoningItemsDropped} reasoning item${reasoningItemsDropped === 1 ? "" : "s"} from ${messagesChanged} ` +
		`message${messagesChanged === 1 ? " was" : "s were"} left out, so restoring this checkpoint brings sessions back without the model's reasoning text.`
	);
}

/** Format v2 sentence: what a delta checkpoint added to the store, or that a full file stands alone. */
function formatSentence(outcome: Extract<CheckpointOutcome, { status: "written" }>): string {
	if (outcome.format !== "delta" || outcome.delta === undefined) {
		return outcome.format === "self-contained" ? " It opens on its own, without this project's checkpoint store." : "";
	}
	const { chunksWritten, chunksReferenced, bytesWritten } = outcome.delta;
	const reused = chunksReferenced - chunksWritten;
	const added = formatSize(bytesWritten + outcome.encryptedBytes);
	return (
		` This checkpoint added ${added} to .sessionport/store (${chunksWritten} new chunk${chunksWritten === 1 ? "" : "s"}, ` +
		`${reused} already stored). Restoring it needs that store; use /checkpoint --self-contained for one file you can move elsewhere.`
	);
}

function countSessions(count: number): string {
	return `${count} session${count === 1 ? "" : "s"}`;
}

/** Human-readable size: bytes under 1 KiB, then KiB, MiB or GiB with one decimal. */
export function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} byte${bytes === 1 ? "" : "s"}`;
	const units = ["KiB", "MiB", "GiB"] as const;
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${value.toFixed(1)} ${units[unit]}`;
}

/**
 * Fixed mode-specific prefix for the retention sentence appended to a written
 * checkpoint report. The prefix names the configured retention mode; only the
 * interpolated adapter counts differ afterward, and no host text is included.
 */
function retentionPrefix(mode: CheckpointRetentionSummary["mode"]): string {
	switch (mode) {
		case "latest":
			return " Experimental retention (latest subagent sessions):";
		case "since-compaction":
			return " Experimental retention (subagents after compaction):";
		case "all":
			return " Experimental retention (all sessions):";
		case "roots":
			return " Experimental retention (last root sessions):";
	}
}

/**
 * Fixed retention sentence appended to a written checkpoint report. The prefix
 * names the configured mode; the remainder states the kept/excluded counts
 * with mode-specific explanations. No raw error text is ever included.
 */
function retentionSentence(retention: CheckpointRetentionSummary): string {
	const prefix = retentionPrefix(retention.mode);
	if (retention.excludedSessionCount > 0) {
		switch (retention.mode) {
			case "latest":
				return (
					`${prefix} kept ${retention.keptSessionCount} of ${retention.projectSessionCount} project sessions ` +
					`(all root sessions plus the latest ${retention.maxSubagentSessions} subagent sessions); ` +
					`${retention.excludedSessionCount} older subagent sessions were excluded.`
				);
			case "since-compaction":
				return (
					`${prefix} kept ${retention.keptSessionCount} of ${retention.projectSessionCount} project sessions ` +
					"(all root sessions plus subagent sessions created after the most recent compaction); " +
					`${retention.excludedSessionCount} older subagent sessions were excluded.`
				);
			case "all":
				return (
					`${prefix} kept ${retention.keptSessionCount} of ${retention.projectSessionCount} project sessions; ` +
					`${retention.excludedSessionCount} subagent sessions were excluded.`
				);
			case "roots":
				return (
					`${prefix} kept ${retention.keptSessionCount} of ${retention.projectSessionCount} project sessions ` +
					`(the ${retention.keptRootCount} most recently active root sessions plus all of their subagent sessions); ` +
					`${retention.excludedSessionCount} older sessions were excluded.`
				);
		}
	}
	return `${prefix} all ${retention.projectSessionCount} project sessions were kept.`;
}

/** The user closed the retention-choice dialog before collection; nothing was written. */
export function reportCheckpointRetentionCanceled(): SessionPortNotification {
	return {
		title: "Checkpoint canceled",
		message: "No checkpoint size option was chosen; no artifact was written.",
		variant: "info",
	};
}

/** Reports one checkpoint failure as a fixed, sanitized category. */
export function reportCheckpointFailure(error: unknown): SessionPortNotification {
	const category = classifyFailure(error);
	switch (category) {
		case "location":
			return checkpointFailure("The active project could not be verified with the host; no artifact was written.");
		case "location-capability":
			return checkpointFailure(
				"This OpenCode host does not expose the project-location capability required to create a checkpoint; no artifact was written.",
			);
		case "capability":
			return checkpointFailure("This OpenCode host does not expose the required session-listing capability; no artifact was written.");
		case "collection":
			return checkpointFailure(checkpointCollectionFailureMessage(error));
		case "path-exists":
			return checkpointFailure("An artifact already exists at that path; nothing was overwritten.");
		case "artifact-path":
			return checkpointFailure("The artifact output path is not usable; no artifact was written.");
		case "artifact-verify":
			return checkpointFailure(
				"The checkpoint did not read back exactly as written, so it was not saved; no artifact was written. Check the disk and try again.",
			);
		case "preflight-size":
			return checkpointFailure(preflightSizeMessage(error));
		case "preflight-disk":
			return checkpointFailure(preflightDiskMessage(error));
		case "delta-store":
			return checkpointFailure(deltaCheckpointMessage(error as DeltaStoreError));
		case "crypto":
			return checkpointFailure(
				cryptoFailureMessage(error, "The checkpoint could not be encrypted; no artifact was written."),
			);
		case "resource":
			return checkpointFailure(
				"The checkpoint could not be built because the session data is too large for the available memory; no artifact was written.",
			);
		case "filesystem": {
			const code = filesystemCode(error);
			const message = code === undefined ? undefined : checkpointFilesystemFailureMessage(code);
			if (message !== undefined) return checkpointFailure(message);
			break;
		}
		case "destinations":
		case "plan":
		case "authentication":
			// Not reachable on the checkpoint path; fall through to the generic case.
			break;
		case "unknown":
			break;
	}
	return checkpointFailure("Checkpoint failed; no artifact was written.");
}

const MIB = 1024 * 1024;
const preflightMiB = (bytes: number) => `${(bytes / MIB).toFixed(1)} MiB`;

/** Fixed copy with numbers only from the typed preflight facts (never the raw error message). */
function preflightSizeMessage(error: unknown): string {
	const facts = (error as CheckpointPreflightError).facts;
	return `This project's sessions add up to ${preflightMiB(facts.payloadBytes)} (${facts.sessionCount} sessions, ${facts.messageCount} messages), above the ${preflightMiB(facts.maxPayloadBytes)} checkpoint limit. Nothing was written and no password was asked for. Choose a smaller retention option and try again.`;
}

function preflightDiskMessage(error: unknown): string {
	const facts = (error as CheckpointPreflightError).facts;
	const free = facts.freeBytes === undefined ? "unknown" : preflightMiB(facts.freeBytes);
	return `The checkpoint can need up to ${preflightMiB(facts.worstCaseArtifactBytes)} of disk space and ${free} is free. Nothing was written and no password was asked for.`;
}

/** Fixed copy per delta-store code for /checkpoint (never the raw error text). */
function deltaCheckpointMessage(error: DeltaStoreError): string {
	switch (error.code) {
		case "store-password-mismatch":
			return "This project's checkpoint store was created with a different password. Use that password, or run /checkpoint --self-contained to write a full checkpoint with this one. Nothing was written.";
		case "invalid-store-header":
			return "This project's checkpoint store (.sessionport/store) is not readable. Run /checkpoint --self-contained to write a full checkpoint. Nothing was written.";
		case "store-busy":
			return "Another SessionPort checkpoint or store cleanup is using this project's checkpoint store right now. Try again when it finishes. Nothing was written.";
		default:
			return "The checkpoint store could not be updated; no checkpoint was written.";
	}
}

/** Fixed copy per delta-store code for /restore. */
function deltaRestoreMessage(error: DeltaStoreError): string {
	switch (error.code) {
		case "chunk-missing":
			return "This delta checkpoint needs data from .sessionport/store that is missing, so nothing was imported and no sessions were changed.";
		case "chunk-invalid":
		case "payload-mismatch":
			return "Data in .sessionport/store failed verification for this checkpoint, so nothing was imported and no sessions were changed.";
		case "store-password-mismatch":
			return "The checkpoint store beside this checkpoint was created with a different password; no sessions were changed.";
		case "invalid-manifest":
		case "invalid-store-header":
			return "This delta checkpoint or its store is not readable; no sessions were changed.";
		case "store-busy":
			return "The checkpoint store is busy; no sessions were changed.";
	}
}

function checkpointFailure(message: string): SessionPortNotification {
	return { title: "Checkpoint failed", message, variant: "error" };
}

/** Existing generic checkpoint collection failure copy; also the fallback for unknown codes. */
const CHECKPOINT_COLLECTION_FAILURE = "Collecting the project's sessions failed; no artifact was written.";

/**
 * Fixed human reason per known `SessionCollectionError` code. This record is
 * the shared explicit allowlist for both the checkpoint and the restore
 * collection category: the raw code is echoed to the user only when it
 * exactly matches one of these keys, and the raw `error.message` (which can
 * contain session/project IDs, paths, and host error text) is never used.
 * Adding a code to `SessionCollectionErrorCode` fails compilation until a
 * fixed reason is added here.
 */
const COLLECTION_FAILURE_REASONS: Readonly<Record<SessionCollectionErrorCode, string>> = {
	"invalid-request": "the session collection request was invalid",
	"invalid-policy": "the session collection policy was invalid",
	"session-list-failed": "the host session list could not be read",
	"message-list-failed": "a session's message history could not be read",
	"malformed-session-page": "the host returned a malformed session list page",
	"malformed-message-page": "the host returned a malformed message list page",
	"malformed-session-record": "the host returned a malformed session record",
	"malformed-message-record": "the host returned a malformed message record",
	"session-project-mismatch": "a listed session did not belong to the requested project",
	"duplicate-session-id": "the host returned a session more than once",
	"duplicate-message-id": "the host returned a message more than once",
	"repeated-session-cursor": "the host repeated a session list cursor",
	"repeated-message-cursor": "the host repeated a message list cursor",
	"session-limit-exceeded": "the session count exceeded the configured limit",
	"message-limit-exceeded": "a session's message count exceeded the configured limit",
	"total-message-limit-exceeded": "the total message count exceeded the configured limit",
	"unsettled-message": "the project history contains an unfinished message",
};

/**
 * Checkpoint collection failure copy: the existing generic message plus
 * `Reason: <fixed human reason> (<known code>).` for a `SessionCollectionError`
 * whose code is on the allowlist. Any other error or code keeps the generic
 * text; only allowlisted literal code strings are ever echoed.
 */
function checkpointCollectionFailureMessage(error: unknown): string {
	return withKnownCollectionReason(error, CHECKPOINT_COLLECTION_FAILURE);
}

/**
 * Shared allowlist lookup for collection failures: appends
 * `Reason: <fixed human reason> (<known code>).` to `base` for a
 * `SessionCollectionError` whose code is on the fixed map. Any other error,
 * non-instance object, or unknown/forged code keeps `base` unchanged; only
 * allowlisted literal code strings are ever echoed.
 */
function withKnownCollectionReason(error: unknown, base: string): string {
	if (!(error instanceof SessionCollectionError)) return base;
	const code: string = error.code;
	if (!Object.hasOwn(COLLECTION_FAILURE_REASONS, code)) return base;
	const reason = COLLECTION_FAILURE_REASONS[code as SessionCollectionErrorCode];
	return `${base} Reason: ${reason} (${code}).`;
}

/* ------------------------------------------------------------------------- */
/* Crypto and filesystem failure reasons (fixed allowlists only)             */
/* ------------------------------------------------------------------------- */

/**
 * Fixed human reason per known `CryptoContainerError` code — the explicit
 * allowlist shared by the checkpoint and restore crypto categories. The raw
 * code is echoed only on an exact key match and the raw `error.message` is
 * never used; crypto messages may carry container internals. Adding a code to
 * `CryptoErrorCode` fails compilation until a fixed reason is added here.
 */
const CRYPTO_FAILURE_REASONS: Readonly<Record<CryptoErrorCode, string>> = {
	"invalid-policy-definition": "the crypto policy configuration was invalid",
	"unknown-policy": "the selected crypto policy is unknown",
	"unknown-kdf-profile": "the crypto key-derivation profile is unknown",
	"invalid-password": "the password material was invalid",
	"unsupported-runtime": "the required crypto runtime is unavailable",
	"invalid-header": "the encrypted artifact header was invalid",
	"unsupported-format-version": "the artifact format version is unsupported",
	"unsupported-algorithm": "the artifact algorithm is unsupported",
	"artifact-too-large": "the encrypted artifact would exceed the configured size limit",
	"invalid-artifact-source": "the checkpoint data stream was invalid",
	"truncated-artifact": "the encrypted artifact ended unexpectedly",
	"invalid-frame": "the encrypted artifact contains an invalid frame",
	"cipher-failure": "encryption or decryption failed",
	"authentication-failed": "the password or artifact authentication failed",
	"unexpected-tag": "the encrypted artifact contains an unexpected frame tag",
	"missing-final-tag": "the encrypted artifact is missing its final frame",
	"trailing-data": "the encrypted artifact contains trailing data",
	"compressed-limit-exceeded": "the compressed checkpoint data exceeds the configured size limit",
	"decompressed-limit-exceeded": "the session data exceeds the configured size limit",
	"expansion-limit-exceeded": "the checkpoint data exceeds the configured compression ratio limit",
	"gzip-error": "the checkpoint data could not be compressed or decompressed",
	"brotli-error": "the compressed data is not a complete Brotli stream",
};

/**
 * Crypto failure copy: appends `Reason: <fixed human reason> (<known code>).`
 * to `base` only for a `CryptoContainerError` whose code is an own key on the
 * fixed map. Any other error or unknown/forged code keeps `base` unchanged;
 * only allowlisted literal code strings are ever echoed, never `error.message`.
 */
function cryptoFailureMessage(error: unknown, base: string): string {
	if (!(error instanceof CryptoContainerError)) return base;
	const code: string = error.code;
	if (!Object.hasOwn(CRYPTO_FAILURE_REASONS, code)) return base;
	const reason = CRYPTO_FAILURE_REASONS[code as CryptoErrorCode];
	return `${base} Reason: ${reason} (${code}).`;
}

/**
 * Fixed checkpoint-write copy per raw filesystem code. Only these codes map to
 * a specific message; every other code falls through to the generic unknown
 * copy. The raw code and `error.message` (which can contain paths) are never
 * echoed.
 */
function checkpointFilesystemFailureMessage(code: string): string | undefined {
	switch (code) {
		case "ENOSPC":
			return "There is not enough free disk space to write the checkpoint; no artifact was written.";
		case "EACCES":
		case "EPERM":
		case "EROFS":
			return "The checkpoint could not be written because the output location is not writable; no artifact was written.";
		case "EBUSY":
		case "ETXTBSY":
		case "EMFILE":
		case "ENFILE":
			return "The checkpoint file could not be written because the output location is busy; no artifact was written.";
		default:
			return undefined;
	}
}

/**
 * Fixed restore-read copy per raw filesystem code (pre-execution only). Only
 * these codes map to a specific message; every other code falls through to the
 * generic unknown copy. The raw code and `error.message` are never echoed.
 */
function restoreFilesystemFailureMessage(code: string): string | undefined {
	switch (code) {
		case "ENOENT":
			return "The checkpoint file no longer exists; no sessions were changed.";
		case "EACCES":
		case "EPERM":
			return "The checkpoint file could not be read because it is not accessible; no sessions were changed.";
		case "EISDIR":
		case "ENOTDIR":
			return "The checkpoint path is not a regular file; no sessions were changed.";
		default:
			return undefined;
	}
}

/* ------------------------------------------------------------------------- */
/* Restore reports                                                           */
/* ------------------------------------------------------------------------- */

/**
 * Exported for compatibility. Bare `/restore` now resolves the newest
 * checkpoint automatically, so the current wiring does not show this usage
 * copy; it documents the optional artifact-path argument.
 */
export function reportRestoreUsage(): SessionPortNotification {
	return {
		title: "Restore usage",
		message:
			"Usage: /restore [artifact-path]. Without a path, the newest checkpoint in the current project's .sessionport directory is used. No sessions were changed.",
		variant: "warning",
	};
}

/**
 * Bare `/restore` with no active project directory: fixed, specific copy with
 * no raw path/error text; nothing was read or changed.
 */
export function reportRestoreNoActiveProject(): SessionPortNotification {
	return {
		title: "Restore unavailable",
		message:
			"The active project directory is unavailable, so the latest checkpoint could not be found; no sessions were changed.",
		variant: "warning",
	};
}

/**
 * Bare `/restore` with no checkpoint in the active project's default
 * `.sessionport/` directory: fixed friendly copy; nothing was read or changed.
 */
export function reportRestoreNoCheckpointFound(): SessionPortNotification {
	return {
		title: "No checkpoint found",
		message:
			"No checkpoint artifact was found in the current project's .sessionport directory; no sessions were changed. Create one with /checkpoint or pass an artifact path to /restore.",
		variant: "warning",
	};
}

/** O-12 capability absence: reported before any artifact read, decrypt, or import. */
export function reportRestoreCapabilityUnavailable(): SessionPortNotification {
	return {
		title: "Restore unavailable",
		message:
			"This OpenCode host does not expose the session-import capability required to restore; no sessions were changed.",
		variant: "warning",
	};
}

/** The user canceled project selection or the password prompt; nothing was changed. */
export function reportRestoreCanceled(): SessionPortNotification {
	return {
		title: "Restore canceled",
		message: "Restore was canceled; no sessions were changed.",
		variant: "info",
	};
}

/** Terminal three-attempt authentication failure; deliberately does not distinguish password vs. damage. */
export function reportRestoreAuthenticationFailed(): SessionPortNotification {
	return {
		title: "Restore stopped",
		message: `The checkpoint could not be opened after ${RESTORE_PASSWORD_ATTEMPT_LIMIT} password attempts; no sessions were changed.`,
		variant: "error",
	};
}

/** Existing generic restore collection failure copy; also the fallback for unknown codes. */
const RESTORE_COLLECTION_FAILURE = "The destination project's sessions could not be read; no sessions were changed.";

/** Existing generic restore plan failure copy; also the fallback for unknown codes. */
const RESTORE_PLAN_FAILURE = "The checkpoint does not match this destination safely; no sessions were changed.";

/**
 * Fixed human reason per known `RestorePlanError` code — the explicit
 * allowlist for the restore plan category. As with collection codes, the raw
 * code is echoed only on an exact key match and the raw `error.message` (which
 * can contain session/message IDs and labels) is never used. Adding a code to
 * `RestorePlanErrorCode` fails compilation until a fixed reason is added here.
 */
const RESTORE_PLAN_REASONS: Readonly<Record<RestorePlanErrorCode, string>> = {
	"invalid-input": "the restore planning request was invalid",
	"malformed-payload": "the checkpoint payload was malformed",
	"malformed-destination": "the destination session history could not be read",
	"divergent-artifact-session": "the checkpoint repeats a session with different content",
	"duplicate-artifact-message-id": "the checkpoint repeats a message ID across sessions",
	"ambiguous-destination": "the destination repeats a session or message ID",
	"dangling-session-reference": "a session reference does not resolve in the destination or plan",
	"dangling-message-reference": "a message reference does not resolve in the destination",
	"session-id-collision": "a planned session ID collides with existing session history",
	"message-id-collision": "a planned message ID collides with existing session history",
	"dependency-cycle": "session parent/reference relationships contain a cycle",
	"derivation-failure": "a remapped session or message ID could not be derived",
};

/**
 * Restore collection failure copy: the existing restore base message plus
 * `Reason: <fixed human reason> (<known code>).` for a known
 * `SessionCollectionError` code (shared allowlist with the checkpoint
 * category). Unknown/forged codes and non-instance errors keep the base text;
 * raw messages, IDs, and paths never leak.
 */
function restoreCollectionFailureMessage(error: unknown): string {
	return withKnownCollectionReason(error, RESTORE_COLLECTION_FAILURE);
}

/**
 * Restore plan failure copy: the existing restore base message plus
 * `Reason: <fixed human reason> (<known code>).` for a `RestorePlanError`
 * whose code is on the allowlist. Unknown/forged codes and non-instance
 * errors keep the base text; raw plan messages (IDs/labels) never leak.
 */
function restorePlanFailureMessage(error: unknown): string {
	if (!(error instanceof RestorePlanError)) return RESTORE_PLAN_FAILURE;
	const code: string = error.code;
	if (!Object.hasOwn(RESTORE_PLAN_REASONS, code)) return RESTORE_PLAN_FAILURE;
	const reason = RESTORE_PLAN_REASONS[code as RestorePlanErrorCode];
	return `${RESTORE_PLAN_FAILURE} Reason: ${reason} (${code}).`;
}

/**
 * Reports one restore failure as a fixed, sanitized category. `executionStarted`
 * is true only once the import executor was invoked; the copy never claims
 * "no sessions were changed" after that point.
 */
export function reportRestoreFailure(error: unknown, executionStarted: boolean): SessionPortNotification {
	if (executionStarted) {
		return {
			title: "Restore stopped",
			message:
				"Restore stopped unexpectedly during execution. Review the session list for partial results; there is no atomic rollback.",
			variant: "error",
		};
	}
	const category = classifyFailure(error);
	switch (category) {
		case "capability":
			return restoreFailure("This OpenCode host does not expose a capability required to restore; no sessions were changed.");
		case "location-capability":
			return restoreFailure(
				"This OpenCode host does not expose the project-location capability required to restore; no sessions were changed.",
			);
		case "location":
			return restoreFailure("The selected project could not be verified with the host; no sessions were changed.");
		case "destinations":
			return restoreFailure("The host project list could not be read; no sessions were changed.");
		case "collection":
			return restoreFailure(restoreCollectionFailureMessage(error));
		case "plan":
			return restoreFailure(restorePlanFailureMessage(error));
		case "artifact-path":
			return restoreFailure("The artifact path is not usable; no sessions were changed.");
		case "path-exists":
			return restoreFailure("The artifact path is not usable for reading; no sessions were changed.");
		case "delta-store":
			return restoreFailure(deltaRestoreMessage(error as DeltaStoreError));
		case "artifact-verify":
		case "preflight-size":
		case "preflight-disk":
			// Checkpoint-only categories; never produced on the restore path.
			return restoreFailure("Restore failed; no sessions were changed.");
		case "authentication":
			return restoreFailure("The checkpoint could not be authenticated; no sessions were changed.");
		case "crypto":
			return restoreFailure(
				cryptoFailureMessage(error, "The file could not be opened as a SessionPort checkpoint; no sessions were changed."),
			);
		case "resource":
			return restoreFailure(
				"The checkpoint could not be processed because its data is too large for the available memory; no sessions were changed.",
			);
		case "filesystem": {
			const code = filesystemCode(error);
			const message = code === undefined ? undefined : restoreFilesystemFailureMessage(code);
			return restoreFailure(message ?? "Restore failed; no sessions were changed.");
		}
		case "unknown":
			return restoreFailure("Restore failed; no sessions were changed.");
	}
}

function restoreFailure(message: string): SessionPortNotification {
	return { title: "Restore failed", message, variant: "error" };
}

/** An authenticated local checkpoint with no restorable sessions. */
export function reportLocalRestoreEmpty(): SessionPortNotification {
	return {
		title: "Nothing to restore",
		message: "The checkpoint contains no sessions; no sessions were imported.",
		variant: "warning",
	};
}

/**
 * Bounded aggregate-only fallback when the replacement preview/outcome dialog
 * could not be displayed after the executor ran. Per-session IDs/titles and raw
 * exception text are omitted; the first encrypted recovery path is shown when
 * one was verified so the user can retain it. No execution failure is claimed.
 */
export function reportRestoreReplacementFallback(report: RestoreReplacementReport): SessionPortNotification {
	const count = (outcome: string): number =>
		report.entries.filter((entry) => entry.outcome === outcome).length;
	const lines = [
		`Restore finished: ${count("replaced")} replaced, ${count("updated")} updated, ${count("copied")} copied, ${count("imported")} imported, ` +
			`${count("skipped")} skipped, ${count("kept")} kept, ${count("failed")} failed, ${count("uncertain")} uncertain ` +
			`(${report.entries.length} total). The per-session report could not be displayed.`,
	];
	if (report.recoveryPath !== undefined) {
		lines.push(`Encrypted recovery file: ${report.recoveryPath}`);
	}
	if (count("failed") > 0 || count("uncertain") > 0 || count("kept") > 0) {
		lines.push("Partial progress: no atomic rollback; review the session list and keep the recovery file.");
	}
	const clean = count("failed") === 0 && count("uncertain") === 0 && count("kept") === 0;
	return {
		title: "Restore finished",
		message: lines.join("\n"),
		variant: clean ? "success" : "warning",
	};
}

/**
 * Reports one completed restore execution: aggregate counts plus per-session
 * facts. Zero sessions never report success; all-skipped results report as
 * informational, not success. Partial progress states the no-rollback policy.
 *
 * Non-empty executions are presented through the designer report dialog
 * instead; this helper remains the truthful empty-result notification (and the
 * defensive empty-result branch of `reportRestoreExecutionFallback`).
 */
export function reportRestoreExecution(result: RestoreExecutionResult): SessionPortNotification {
	const { summary } = result;
	if (summary.total === 0) {
		return {
			title: "Nothing to restore",
			message: "The checkpoint contains no sessions; no sessions were imported.",
			variant: "warning",
		};
	}
	const lines: string[] = [
		`Restore finished: ${summary.imported} imported, ${summary.skipped} skipped, ${summary.failed} failed, ` +
			`${summary.blocked} blocked, ${summary.notAttempted} not attempted (${summary.total} total).`,
	];
	for (const outcome of result.outcomes) {
		const fields = [outcome.sourceSessionID, outcome.classification, outcome.status];
		if (outcome.skipReason !== undefined) fields.push(outcome.skipReason);
		lines.push(fields.join(" · "));
	}
	if (summary.failed > 0 || summary.blocked > 0 || summary.notAttempted > 0) {
		lines.push("Partial progress: no atomic rollback; imported sessions remain.");
	}
	const clean = summary.failed === 0 && summary.blocked === 0 && summary.notAttempted === 0;
	const variant = !clean ? "warning" : summary.imported > 0 ? "success" : "info";
	return {
		title: "Restore finished",
		message: lines.join("\n"),
		variant,
	};
}

/* ------------------------------------------------------------------------- */
/* Restore report dialog integration                                         */
/* ------------------------------------------------------------------------- */

/**
 * Maps one completed, already-sanitized execution result into the designer's
 * `RestoreReportPresentationModel`. Only aggregate counts and display-safe
 * per-session facts (source session ID, planner classification, execution
 * status, and planner skip reason) cross into the model; the derived target
 * session ID, host data, and exception objects are never included.
 */
export function mapRestoreExecutionToReportPresentation(result: RestoreExecutionResult): RestoreReportPresentationModel {
	const sessions: RestoreReportSession[] = result.outcomes.map((outcome) => ({
		sessionID: outcome.sourceSessionID,
		classification: outcome.classification,
		status: outcome.status,
		...(outcome.skipReason !== undefined ? { skipReason: outcome.skipReason } : {}),
	}));
	return {
		summary: {
			total: result.summary.total,
			imported: result.summary.imported,
			skipped: result.summary.skipped,
			failed: result.summary.failed,
			blocked: result.summary.blocked,
			notAttempted: result.summary.notAttempted,
		},
		sessions,
	};
}

/**
 * Bounded aggregate-only fallback for a completed non-empty execution whose
 * interactive report dialog could not be displayed. The execution already
 * finished, so this copy never reports an execution failure; it contains only
 * aggregate counts, a fixed display-failure note, and the partial-progress
 * no-rollback notice when the result is partial. No per-session lines, raw
 * exception text, or dialog error text are ever included.
 */
export function reportRestoreExecutionFallback(result: RestoreExecutionResult): SessionPortNotification {
	const { summary } = result;
	if (summary.total === 0) {
		// Defensive: an empty result keeps the truthful non-success copy.
		return reportRestoreExecution(result);
	}
	const clean = summary.failed === 0 && summary.blocked === 0 && summary.notAttempted === 0;
	const variant = !clean ? "warning" : summary.imported > 0 ? "success" : "info";
	const lines = [
		`Restore finished: ${summary.imported} imported, ${summary.skipped} skipped, ${summary.failed} failed, ` +
			`${summary.blocked} blocked, ${summary.notAttempted} not attempted (${summary.total} total). ` +
			"The per-session report could not be displayed.",
	];
	if (!clean) {
		lines.push("Partial progress: no atomic rollback; imported sessions remain.");
	}
	return {
		title: "Restore finished",
		message: lines.join("\n"),
		variant,
	};
}

/* ------------------------------------------------------------------------- */
/* Error classification (classes/codes only; never message text)             */
/* ------------------------------------------------------------------------- */

type FailureCategory =
	| "capability"
	| "location"
	| "location-capability"
	| "destinations"
	| "collection"
	| "plan"
	| "artifact-path"
	| "path-exists"
	| "artifact-verify"
	| "preflight-size"
	| "preflight-disk"
	| "delta-store"
	| "authentication"
	| "crypto"
	| "resource"
	| "filesystem"
	| "unknown";

/**
 * Reads only a string `code` from a non-null, non-array object. Raw fs errors
 * propagate unwrapped from the artifact writer/reader; their messages (which
 * contain paths) are never inspected.
 */
function filesystemCode(error: unknown): string | undefined {
	if (error === null || typeof error !== "object" || Array.isArray(error)) return undefined;
	const code = (error as { readonly code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

function classifyFailure(error: unknown): FailureCategory {
	if (error instanceof HostAdapterError) {
		return error.code === "capability-unavailable" ? "capability" : "unknown";
	}
	if (error instanceof LocationResolutionError) {
		return error.code === "capability-unavailable" ? "location-capability" : "location";
	}
	if (error instanceof ProjectDestinationError) return "destinations";
	if (error instanceof SessionCollectionError) return "collection";
	if (error instanceof RestorePlanError) return "plan";
	if (error instanceof ArtifactFileError) {
		if (error.code === "path-exists") return "path-exists";
		return error.code === "verify-failed" ? "artifact-verify" : "artifact-path";
	}
	if (error instanceof DeltaStoreError) return "delta-store";
	if (error instanceof CheckpointPreflightError) {
		return error.code === "payload-too-large" ? "preflight-size" : "preflight-disk";
	}
	if (error instanceof CryptoContainerError) {
		return error.code === "authentication-failed" ? "authentication" : "crypto";
	}
	// Checked before the filesystem probe: a RangeError carrying a `code` is a
	// resource failure, not a raw filesystem failure.
	if (error instanceof RangeError) return "resource";
	if (filesystemCode(error) !== undefined) return "filesystem";
	return "unknown";
}
