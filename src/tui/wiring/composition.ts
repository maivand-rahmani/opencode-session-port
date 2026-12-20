/**
 * SessionPort TUI command composition (Phase 2 experimental wiring).
 *
 * `createSessionPortHandlers` composes the completed Phase 2-4 seams into the
 * two injected command callbacks consumed by `installSessionPortCommands`:
 *
 * `/checkpoint [artifact-path]`
 *   1. resolve the active project from `context.location.directory` through the
 *      public `location.get` resolver (exact response matching; fail closed);
 *   2. `runCheckpointFlow` — exhaustive project-scoped collection including the
 *      owner-approved 2026-10-18 recursive `parentID`/`fork.sessionID`
 *      dependency closure (a dependency-capable read adapter is created here
 *      and only here; a host without callable `session.get` fails closed
 *      through the existing sanitized capability report), fail (never
 *      truncate) on any collection cap, matching password prompt, P-15 path
 *      resolution, seal, exclusive encrypted write;
 *   3. report path/size/session-count facts or a sanitized failure.
 *
 * `/restore [artifact-path]`
 *   1. probe `session.import` capability FIRST — before any filesystem
 *      discovery, artifact read, decrypt, or import (O-12, both forms);
 *   2. when no artifact path is given (bare `/restore`), read the active
 *      project directory, fail closed with fixed copy when it is unavailable,
 *      and resolve the newest checkpoint in that project's `.sessionport/`
 *      directory through the injected resolver; no latest file reports a
 *      fixed no-checkpoint copy. An explicit path bypasses this lookup (and
 *      the active-directory read) entirely. No active `location.get` and no
 *      automatic destination selection are used for either form;
 *   3. enumerate existing host projects via `project.list`, let the user select
 *      with `selectRestoreProject`;
 *   4. call `location.get` ONLY for the selected candidate and require an exact
 *      project-ID/directory match (E42 side effect; OQ-16 stays OPEN);
 *   5. `runRestorePreflightWithPasswordAttempts` — up to three password
 *      attempts, full authentication, strict parse, destination snapshot, the
 *      required metadata-only cross-project session-ID occupancy inventory
 *      (reusing the already-validated selection candidates; no second
 *      `project.list`, no `location.get`, no message reads), and `planRestore`
 *      before anything else happens;
 *   6. `runRestoreExecution` — sequential parent-first imports with the
 *      explicit target on every call, no retries, no rollback promise;
 *   7. present the completed non-empty result through the designer-owned
 *      keyboard-navigable report dialog (aggregate/per-session facts only); an
 *      empty result keeps the truthful non-success notification, and a
 *      dialog-display failure falls back to bounded aggregate-only copy.
 *
 * No fallback artifact: a corrupt file, wrong password, or read failure stops
 * the command; an older checkpoint is never silently substituted.
 *
 * Hard boundaries: no shell/Git, no LLM/model call, no historical tool replay,
 * no direct database access, no `project.update`; passwords stay masked and are
 * owned/zeroed by the orchestration helpers; only already-sealed ciphertext is
 * written and only encrypted artifacts are read. Everything is injected through
 * `SessionPortHandlerDependencies`, so tests use fake clients, fake crypto,
 * fake artifact I/O, fake dialogs, and a fake report presenter only.
 *
 * Platform policy: registration is gated in `install.ts`; this module itself
 * makes no platform-support claim.
 */

import {
	snapshotJsonValue,
	type ByteSource,
	type CheckpointCryptoFactory,
	type CheckpointPayload,
	type JsonObject,
	type SessionRecord,
} from "../../core/contracts/index.ts";
import { statfs } from "node:fs/promises";
import * as path from "node:path";
import { collectCheckpointPayload } from "../../core/sessions/index.ts";
import { collectSessionMessages } from "../../core/sessions/collector.ts";
import type { SessionCollectionPolicy, SessionDependencyReadPort } from "../../core/sessions/index.ts";
import type { RemappedIdDeriver } from "../../core/restore/index.ts";
import type {
	ResolveCheckpointOutputPathOptions,
	ResolveLatestCheckpointArtifactOptions,
	ResolveRecoveryArtifactPathOptions,
} from "../artifacts/files.ts";
import { createLocationResolver, LocationResolutionError } from "../adapters/location-resolver.ts";
import { createProjectDestinationsAdapter, type ProjectDestinationCandidate } from "../adapters/project-destinations.ts";
import { createSessionIdInventory } from "../adapters/session-id-inventory.ts";
import { createSubagentRetentionPort, readCheckpointRetentionInsights } from "../adapters/session-retention.ts";
import type { CheckpointRetentionInsights } from "../adapters/session-retention.ts";
import { createSessionDependencyReadAdapter, createSessionReadAdapter } from "../adapters/session-read.ts";
import { createSessionImportAdapter, probeSessionImportCapability } from "../adapters/session-import.ts";
import { createSessionReferenceInventoryPort } from "../adapters/session-reference-inventory.ts";
import {
	createReplacementDeletePortFactory,
	createReplacementReferenceInventoryReader,
	referenceInventoryFromAdapter,
} from "../orchestration/newreplacement-execution.ts";
import {
	runCheckpointFlow,
	runCheckpointPreflight,
	runLocalRestore,
	runRestoreExecution,
	runRestorePreflightWithPasswordAttempts,
	type LocalRestoreUiPort,
	type RestoreExecutionResult,
} from "../orchestration/index.ts";
import { requireCallable, isRecordValue } from "../orchestration/shared.ts";
import { createDeltaAwareCryptoFactory, writeDeltaChunks } from "../orchestration/delta-checkpoint.ts";
import { selectRestoreProject, type RestoreProjectDialog } from "../ui/restore-project-selector.ts";
import type { RestoreReportPresentationModel } from "../ui/restore-report-flow.ts";
import type { SessionPortCommandHandlers } from "../ui/sessionport-commands.tsx";
import {
	EXPERIMENTAL_COLLECTION_POLICY,
	EXPERIMENTAL_CRYPTO_POLICY,
	EXPERIMENTAL_CRYPTO_POLICY_DEFINITION,
	EXPERIMENTAL_DELTA_STORE_SETTINGS,
	EXPERIMENTAL_MAX_PASSWORD_BYTES,
	EXPERIMENTAL_RETENTION_RECOMMENDATION_WINDOW_DAYS,
	EXPERIMENTAL_SUBAGENT_RETENTION,
} from "./experimental-profile.ts";
import {
	mapRestoreExecutionToReportPresentation,
	reportCheckpointFailure,
	reportCheckpointOutcome,
	reportCheckpointRetentionCanceled,
	reportRestoreAuthenticationFailed,
	reportRestoreCanceled,
	reportRestoreCapabilityUnavailable,
	reportCompactRestore,
	reportLocalRestoreEmpty,
	reportRestoreExecution,
	reportRestoreExecutionFallback,
	reportRestoreFailure,
	reportRestoreNoActiveProject,
	reportRestoreNoCheckpointFound,
	reportRestoreReplacementFallback,
	type SessionPortNotification,
} from "./reports.ts";

/* ------------------------------------------------------------------------- */
/* Injected dependency surface                                               */
/* ------------------------------------------------------------------------- */

/** One notification sink; the install layer maps it to `context.ui.toast`. */
export type SessionPortNotifier = (notification: SessionPortNotification) => void;

/**
 * Masked password provider: one call per prompt, resolves with the UTF-8 bytes
 * or `undefined` on cancel. The experimental 4-KiB byte limit is always passed.
 */
export type SessionPortPasswordProvider = (
	mode: "checkpoint" | "restore",
	maxPasswordBytes: number,
) => Promise<Uint8Array | undefined>;

/**
 * One user-chosen checkpoint retention policy. `maxSubagentSessions: null`
 * means no cap (valid with `since-compaction`); `0` keeps roots only.
 */
export interface CheckpointRetentionChoice {
	readonly mode: "since-compaction" | "latest" | "all" | "roots";
	readonly maxSubagentSessions: number | null;
	/** Required for `"roots"`; ignored by the adapter for every other mode. */
	readonly maxRootSessions: number | null;
}

/** Explicit, fully injected command dependencies. Every effect is supplied by the caller. */
export interface SessionPortHandlerDependencies {
	/** Host-provided public client (untrusted); all host methods go through the existing adapters. */
	readonly client: unknown;
	/** Live read of the active project directory (`context.location?.directory`). */
	readonly getActiveDirectory: () => string | undefined;
	/** Host dialog selection surface for the restore destination. */
	readonly dialog: RestoreProjectDialog;
	/**
	 * Optional native checkpoint-retention chooser. When present, it runs after
	 * project resolution and before any session read; `undefined` means the user
	 * canceled and nothing is collected or written. The chooser receives
	 * metadata-only root-age insights (the project session list; no messages)
	 * so it can explain the options and recommend one. When absent, the
	 * configured experimental default applies.
	 */
	readonly chooseCheckpointRetention?: (
		insights: CheckpointRetentionInsights,
	) => Promise<CheckpointRetentionChoice | undefined>;
	/**
	 * Optional native restore import-mode chooser. When present, it runs after
	 * destination selection and before decrypt/import; `undefined` means the
	 * user canceled. When absent, `"replace"` preserves the existing behavior.
	 */
	readonly chooseRestoreImportMode?: () => Promise<"replace" | "keep" | undefined>;
	/** Sanitized notification sink. */
	readonly notify: SessionPortNotifier;
	/** Legacy report presenter retained for compatibility; unused when `restoreReplacementUi` is supplied. */
	readonly showRestoreReport: (model: RestoreReportPresentationModel) => void;
	/**
	 * Local-first 0.1.7 preview/report UI. When present, the restore command uses
	 * the real replacement executor and never calls `showRestoreReport`, so the
	 * two presentation paths cannot display duplicate reports.
	 */
	readonly restoreReplacementUi?: LocalRestoreUiPort;
	/** Exclusive recovery-artifact path resolver (production: `.sessionport/recovery-...`). */
	readonly resolveRecoveryArtifactPath?: (options: ResolveRecoveryArtifactPathOptions) => Promise<string>;
	/** Explicit clock for the replacement executor (tests inject a deterministic clock). */
	readonly clock?: () => number;
	/** Masked password provider (real UI or a fake in tests). */
	readonly requestPassword: SessionPortPasswordProvider;
	/** Initialized crypto factory; production uses the experimental profile (historical `-win-` selector name). */
	readonly cryptoFactory: CheckpointCryptoFactory;
	/** Remapped-ID deriver for restore planning. */
	readonly idDeriver: RemappedIdDeriver;
	/** P-15 artifact output-path resolver. */
	readonly resolveCheckpointOutputPath: (options: ResolveCheckpointOutputPathOptions) => Promise<string>;
	/**
	 * Bare `/restore` latest-artifact resolver: newest `.sessionport` artifact
	 * under the project's default `.sessionport/` directory, or `undefined`
	 * when none exists. Production uses the filesystem resolver; tests inject a
	 * fake so no real discovery happens.
	 */
	readonly resolveLatestCheckpointArtifact: (
		options: ResolveLatestCheckpointArtifactOptions,
	) => Promise<string | undefined>;
	/** Exclusive encrypted-artifact writer (ciphertext only). */
	readonly writeEncryptedArtifact: (targetPath: string, source: ByteSource) => Promise<number>;
	/**
	 * Free-space probe for the checkpoint preflight. Optional: the default uses
	 * `statfs`; it resolves `undefined` (check skipped) where unsupported.
	 */
	readonly freeDiskBytes?: (directory: string) => Promise<number | undefined>;
	/**
	 * Format v2 delta writer (production: `writeDeltaChunks`). When absent,
	 * every checkpoint is self-contained (the format v1 behavior), so fakes
	 * never touch a real store.
	 */
	readonly writeDeltaChunks?: typeof writeDeltaChunks;
	/** Lazy encrypted-artifact reader (no IO until iterated). */
	readonly readEncryptedArtifact: (targetPath: string) => ByteSource;
}

/* ------------------------------------------------------------------------- */
/* createSessionPortHandlers                                                 */
/* ------------------------------------------------------------------------- */

/**
 * Builds the two command callbacks. Dependency shape is validated fail-closed
 * before any handler runs; host/API and orchestration errors are converted to
 * sanitized reports inside each handler and are never rethrown to the host.
 */
export function createSessionPortHandlers(dependencies: SessionPortHandlerDependencies): SessionPortCommandHandlers {
	if (!isRecordValue(dependencies)) {
		throw new TypeError("createSessionPortHandlers requires an explicit dependency object");
	}
	requireCallable(dependencies.getActiveDirectory, "getActiveDirectory");
	requireCallable(dependencies.notify, "notify");
	requireCallable(dependencies.showRestoreReport, "showRestoreReport");
	requireCallable(dependencies.requestPassword, "requestPassword");
	requireCallable(dependencies.resolveCheckpointOutputPath, "resolveCheckpointOutputPath");
	requireCallable(dependencies.resolveLatestCheckpointArtifact, "resolveLatestCheckpointArtifact");
	requireCallable(dependencies.writeEncryptedArtifact, "writeEncryptedArtifact");
	requireCallable(dependencies.readEncryptedArtifact, "readEncryptedArtifact");
	if (!isRecordValue(dependencies.cryptoFactory) || typeof dependencies.cryptoFactory.create !== "function") {
		throw new TypeError("createSessionPortHandlers requires a CheckpointCryptoFactory with a create(policy) function");
	}
	if (!isRecordValue(dependencies.idDeriver) || typeof dependencies.idDeriver.derive !== "function") {
		throw new TypeError("createSessionPortHandlers requires a RemappedIdDeriver with a derive(namespace, identity, id) function");
	}
	if (!isRecordValue(dependencies.dialog) || typeof dependencies.dialog.select !== "function") {
		throw new TypeError("createSessionPortHandlers requires a dialog with a select(options) function");
	}
	if (dependencies.restoreReplacementUi !== undefined) {
		if (
			!isRecordValue(dependencies.restoreReplacementUi) ||
			typeof dependencies.restoreReplacementUi.confirm !== "function" ||
			typeof dependencies.restoreReplacementUi.report !== "function"
		) {
			throw new TypeError("restoreReplacementUi must provide confirm(preview) and report(report)");
		}
		requireCallable(dependencies.resolveRecoveryArtifactPath, "resolveRecoveryArtifactPath");
		if (dependencies.clock !== undefined) requireCallable(dependencies.clock, "clock");
	}

	// Format v2: restore must resolve delta manifests through the store beside
	// the artifact. The reader is wrapped so each ByteSource it returns is
	// mapped to its file, and the crypto factory is wrapped so openAndStage
	// rebuilds the exact payload for delta checkpoints (self-contained
	// artifacts pass through unchanged).
	const artifactPaths = new WeakMap<object, string>();
	const readEncryptedArtifact = (targetPath: string): ByteSource => {
		const source = dependencies.readEncryptedArtifact(targetPath);
		if (typeof targetPath === "string" && typeof source === "object" && source !== null) {
			artifactPaths.set(source, path.resolve(targetPath));
		}
		return source;
	};
	const withDeltaRestore: SessionPortHandlerDependencies = {
		...dependencies,
		readEncryptedArtifact,
		cryptoFactory: createDeltaAwareCryptoFactory(
			dependencies.cryptoFactory,
			(source) => artifactPaths.get(source),
			EXPERIMENTAL_DELTA_STORE_SETTINGS,
		),
	};

	return {
		async checkpoint(rawInput: string | undefined): Promise<void> {
			await runCheckpointCommand(dependencies, rawInput);
		},
		async restore(rawInput: string | undefined): Promise<void> {
			await runRestoreCommand(withDeltaRestore, rawInput);
		},
	};
}

/* ------------------------------------------------------------------------- */
/* /checkpoint                                                               */
/* ------------------------------------------------------------------------- */

async function runCheckpointCommand(
	dependencies: SessionPortHandlerDependencies,
	rawInput: string | undefined,
): Promise<void> {
	const { explicitOutputPath, selfContained, compact } = parseCheckpointArguments(rawInput);
	try {
		const activeDirectory = dependencies.getActiveDirectory();
		if (typeof activeDirectory !== "string" || activeDirectory.trim().length === 0) {
			throw new LocationResolutionError(
				"invalid-request",
				"The active project directory is unavailable; checkpoint requires an active project",
			);
		}
		// One explicit location.get for the active directory (E42 side effect).
		const resolved = await createLocationResolver(dependencies.client).resolveActiveProject(activeDirectory);
		// Checkpoint collection resolves schema-referenced dependencies, so it
		// needs the dependency-capable read port (session.list/message.list plus
		// session.get). This is the only place that adapter is created; the
		// restore path below keeps the list-only adapter.
		// The retention choice is a user-facing control; when the host UI
		// supplies it, the chooser first receives metadata-only root-age
		// insights (project session list; no messages) so it can explain the
		// options and recommend one. Canceling means no collection, no password
		// prompt, and no write.
		let retentionChoice: CheckpointRetentionChoice | undefined;
		if (dependencies.chooseCheckpointRetention === undefined) {
			retentionChoice = EXPERIMENTAL_SUBAGENT_RETENTION;
		} else {
			const insights = await readCheckpointRetentionInsights({
				readPort: createSessionReadAdapter(dependencies.client),
				projectID: resolved.projectID,
				policy: EXPERIMENTAL_COLLECTION_POLICY,
				now: dependencies.clock?.() ?? Date.now(),
				recentDays: EXPERIMENTAL_RETENTION_RECOMMENDATION_WINDOW_DAYS,
			});
			retentionChoice = await dependencies.chooseCheckpointRetention(insights);
		}
		if (retentionChoice === undefined) {
			dependencies.notify(reportCheckpointRetentionCanceled());
			return;
		}
		const readPort = createSessionDependencyReadAdapter(dependencies.client);
		// Checkpoint-only retention: every root session plus the chosen subagent
		// selection. Restore destination snapshots keep using the full collection.
		const retention = await createSubagentRetentionPort({
			readPort,
			projectID: resolved.projectID,
			policy: EXPERIMENTAL_COLLECTION_POLICY,
			mode: retentionChoice.mode,
			maxSubagentSessions: retentionChoice.maxSubagentSessions,
			maxRootSessions: retentionChoice.maxRootSessions,
		});
		const outcome = await runCheckpointFlow(retention.port, {
			projectID: resolved.projectID,
			projectDirectory: resolved.directory,
			policy: EXPERIMENTAL_COLLECTION_POLICY,
			cryptoFactory: dependencies.cryptoFactory,
			cryptoPolicy: EXPERIMENTAL_CRYPTO_POLICY,
			resolveCheckpointOutputPath: dependencies.resolveCheckpointOutputPath,
			writeEncryptedArtifact: dependencies.writeEncryptedArtifact,
			requestPassword: (purpose) => dependencies.requestPassword(purpose, EXPERIMENTAL_MAX_PASSWORD_BYTES),
			...(explicitOutputPath !== undefined ? { explicitOutputPath } : {}),
			...(compact ? { compact: true } : {}),
			// Format v2: the default `/checkpoint` writes a delta checkpoint over
			// the project's store. An explicit path (an export for elsewhere) or
			// `--self-contained` writes one full artifact that needs no store.
			...(selfContained || dependencies.writeDeltaChunks === undefined
				? {}
				: {
						writeDelta: (payload: CheckpointPayload, password: Uint8Array, artifactPath: string) =>
							dependencies.writeDeltaChunks!(payload, password, path.dirname(artifactPath), EXPERIMENTAL_DELTA_STORE_SETTINGS),
					}),
			// Exact payload size against the same cap seal enforces, and free disk
			// space against the worst-case artifact, before the password prompt.
			preflight: (payload) =>
				runCheckpointPreflight({
					payload,
					limits: {
						maxDecompressedBytes: EXPERIMENTAL_CRYPTO_POLICY_DEFINITION.limits.maxDecompressedBytes,
						maxArtifactBytes: EXPERIMENTAL_CRYPTO_POLICY_DEFINITION.limits.maxArtifactBytes,
						frameBytes: EXPERIMENTAL_CRYPTO_POLICY_DEFINITION.framing.chunkBytes,
					},
					outputDirectory:
						explicitOutputPath === undefined
							? resolved.directory
							: path.dirname(path.resolve(resolved.directory, explicitOutputPath)),
					freeBytes: dependencies.freeDiskBytes ?? defaultFreeDiskBytes,
				}),
		});
		dependencies.notify(reportCheckpointOutcome(outcome, retention.summary));
	} catch (error) {
		dependencies.notify(reportCheckpointFailure(error));
	}
}

/** Free bytes available to this process at `directory`, or `undefined` when unknown. */
async function defaultFreeDiskBytes(directory: string): Promise<number | undefined> {
	try {
		const stats = await statfs(directory);
		const free = Number(stats.bavail) * Number(stats.bsize);
		return Number.isSafeInteger(free) && free >= 0 ? free : undefined;
	} catch {
		return undefined;
	}
}

/* ------------------------------------------------------------------------- */
/* /restore                                                                  */
/* ------------------------------------------------------------------------- */

async function runRestoreCommand(
	dependencies: SessionPortHandlerDependencies,
	rawInput: string | undefined,
): Promise<void> {
	// `undefined` means no explicit path: bare `/restore` uses the newest
	// checkpoint in the active project's `.sessionport/` directory.
	const explicitArtifactPath = parseRestoreArtifactArgument(rawInput);

	// O-12: capability absence is the first check — before any filesystem
	// discovery, file read, decrypt, destination enumeration, or import.
	const capability = probeSessionImportCapability(dependencies.client);
	if (!capability.available) {
		dependencies.notify(reportRestoreCapabilityUnavailable());
		return;
	}

	let executionStarted = false;
	try {
		let artifactPath: string;
		if (explicitArtifactPath !== undefined) {
			// Explicit paths bypass the active-project lookup entirely.
			artifactPath = explicitArtifactPath;
		} else {
			const activeDirectory = dependencies.getActiveDirectory();
			if (typeof activeDirectory !== "string" || activeDirectory.trim().length === 0) {
				dependencies.notify(reportRestoreNoActiveProject());
				return;
			}
			const latest = await dependencies.resolveLatestCheckpointArtifact({ projectDirectory: activeDirectory });
			if (latest === undefined) {
				dependencies.notify(reportRestoreNoCheckpointFound());
				return;
			}
			artifactPath = latest;
		}

		// Candidate enumeration and user selection happen before any location.get
		// or artifact access; a canceled selection changes nothing.
		const destinations = await createProjectDestinationsAdapter(dependencies.client).listDestinations();
		const selected = await selectRestoreProject(dependencies.dialog, destinations);
		if (selected === undefined) {
			dependencies.notify(reportRestoreCanceled());
			return;
		}

		// location.get ONLY for the selected candidate; exact ID/directory match
		// is required before any artifact read/decrypt/import (E42; OQ-16 OPEN).
		const resolved = await createLocationResolver(dependencies.client).resolveSelectedProject({
			projectID: selected.projectID,
			targetDirectory: selected.targetDirectory,
		});

		if (dependencies.restoreReplacementUi !== undefined) {
			await runLocalRestoreCommand(dependencies, {
				artifactPath,
				destinationProjectID: resolved.projectID,
				targetDirectory: resolved.directory,
				destinations,
			});
			return;
		}

		// Destination snapshot uses the same explicit project scope and the
		// experimental collection bounds; it is read by runRestorePreflight only
		// after full authentication and strict parsing. The cross-project
		// session-ID inventory reuses the already-validated selection candidates
		// (no second project.list) and scans only session metadata (no message
		// reads, no location.get, no import). The list-only adapter is
		// intentional: restore never resolves `session.get` and never performs
		// dependency lookup for the destination snapshot.
		const readPort = createSessionReadAdapter(dependencies.client);
		const sessionIdInventory = createSessionIdInventory({
			readPort,
			projects: destinations,
			selectedProjectID: resolved.projectID,
			policy: EXPERIMENTAL_COLLECTION_POLICY,
		});
		const outcome = await runRestorePreflightWithPasswordAttempts(dependencies.client, {
			artifactPath,
			destinationProjectID: resolved.projectID,
			targetDirectory: resolved.directory,
			cryptoFactory: dependencies.cryptoFactory,
			cryptoPolicy: EXPERIMENTAL_CRYPTO_POLICY,
			readEncryptedArtifact: dependencies.readEncryptedArtifact,
			requestPassword: (purpose) => dependencies.requestPassword(purpose, EXPERIMENTAL_MAX_PASSWORD_BYTES),
			readDestination: async (projectID) =>
				(await collectCheckpointPayload(readPort, { projectID, policy: EXPERIMENTAL_COLLECTION_POLICY })).sessions,
			readGloballyVisibleSessionIDs: () => sessionIdInventory.readGloballyVisibleSessionIDs(),
			idDeriver: dependencies.idDeriver,
		});

		if (outcome.status === "capability-unavailable") {
			dependencies.notify(reportRestoreCapabilityUnavailable());
			return;
		}
		if (outcome.status === "canceled") {
			dependencies.notify(reportRestoreCanceled());
			return;
		}
		if (outcome.status === "authentication-failed") {
			dependencies.notify(reportRestoreAuthenticationFailed());
			return;
		}

		// Only a completed preflight reaches execution; every import carries the
		// explicit target directory through the existing adapter (O-16).
		const importer = createSessionImportAdapter(dependencies.client);
		executionStarted = true;
		const result = await runRestoreExecution({
			plan: outcome.plan,
			importer,
			targetDirectory: outcome.targetDirectory,
		});
		reportRestoreOutcome(dependencies, result);
	} catch (error) {
		dependencies.notify(reportRestoreFailure(error, executionStarted));
	}
}

/* ------------------------------------------------------------------------- */
/* Restore outcome presentation                                              */
/* ------------------------------------------------------------------------- */

/**
 * Presents one completed restore execution. A non-empty result is mapped to the
 * designer's `RestoreReportPresentationModel` and shown in the keyboard-
 * navigable report dialog (up to the experimental session cap of outcomes, one
 * navigable entry each) instead of a per-session toast. An empty result keeps
 * the truthful non-success notification.
 *
 * If the report dialog (or the mapping into its model) throws after execution,
 * the execution is still reported as finished through bounded aggregate-only
 * copy: a display failure is never reported as an execution failure, and no raw
 * exception text or per-session content reaches the notification.
 */
function reportRestoreOutcome(dependencies: SessionPortHandlerDependencies, result: RestoreExecutionResult): void {
	if (result.summary.total === 0) {
		dependencies.notify(reportRestoreExecution(result));
		return;
	}
	try {
		dependencies.showRestoreReport(mapRestoreExecutionToReportPresentation(result));
	} catch {
		dependencies.notify(reportRestoreExecutionFallback(result));
	}
}

/* ------------------------------------------------------------------------- */
/* Local-first 0.1.7 restore path                                            */
/* ------------------------------------------------------------------------- */

/**
 * Runs the local-first replacement flow with the real core planner, real
 * replacement executor, and real adapter-backed exact readback. The list-only
 * destination snapshot remains the collision/destination source; `session.get`
 * plus bounded `message.list` is used only for exact full-record reads.
 */
async function runLocalRestoreCommand(
	dependencies: SessionPortHandlerDependencies,
	params: {
		readonly artifactPath: string;
		readonly destinationProjectID: string;
		readonly targetDirectory: string;
		readonly destinations: readonly ProjectDestinationCandidate[];
	},
): Promise<void> {
	try {
		// Import mode is a user-facing control: keep-existing never deletes;
		// replace preserves the verified delete+import behavior. Canceling here
		// means no artifact read, password prompt, or import.
		const importMode =
			dependencies.chooseRestoreImportMode === undefined
				? "replace"
				: await dependencies.chooseRestoreImportMode();
		if (importMode === undefined) {
			dependencies.notify(reportRestoreCanceled());
			return;
		}
		const readPort = createSessionReadAdapter(dependencies.client);
		const sessionIdInventory = createSessionIdInventory({
			readPort,
			projects: params.destinations,
			selectedProjectID: params.destinationProjectID,
			policy: EXPERIMENTAL_COLLECTION_POLICY,
		});

		let dependencyPort: SessionDependencyReadPort | undefined;
		try {
			dependencyPort = createSessionDependencyReadAdapter(dependencies.client);
		} catch {
			dependencyPort = undefined;
		}
		const readSession =
			dependencyPort === undefined
				? async (_sessionID: string): Promise<SessionRecord | undefined> => {
						throw new Error("session.get is unavailable; exact full-record verification is impossible");
					}
				: createExactSessionRecordReader(dependencyPort, EXPERIMENTAL_COLLECTION_POLICY);

		const referencePort = createSessionReferenceInventoryPort(dependencies.client, {
			scope: { kind: "global" },
			policy: EXPERIMENTAL_COLLECTION_POLICY,
		});
		const referenceReader = createReplacementReferenceInventoryReader(referencePort);
		// Missing exact-read capability means no delete can ever be re-proven.
		// Force copy-only previews and truthful candidate-verification failures
		// instead of silently weakening the readback.
		const safeReferenceReader =
			dependencyPort === undefined
				? async () => ({ infos: [], complete: false })
				: referenceReader;

		const outcome = await runLocalRestore({
			artifactPath: params.artifactPath,
			destinationProjectID: params.destinationProjectID,
			targetDirectory: params.targetDirectory,
			cryptoFactory: dependencies.cryptoFactory,
			cryptoPolicy: EXPERIMENTAL_CRYPTO_POLICY,
			readEncryptedArtifact: dependencies.readEncryptedArtifact,
			requestPassword: (purpose) => dependencies.requestPassword(purpose, EXPERIMENTAL_MAX_PASSWORD_BYTES),
			readDestination: async (projectID) =>
				(await collectCheckpointPayload(readPort, {
					projectID,
					policy: EXPERIMENTAL_COLLECTION_POLICY,
				})).sessions,
			readGloballyVisibleSessionIDs: () => sessionIdInventory.readGloballyVisibleSessionIDs(),
			readSession,
			readReferenceInventory: safeReferenceReader,
			importer: createSessionImportAdapter(dependencies.client),
			deletePortFactory: createReplacementDeletePortFactory(dependencies.client),
			resolveRecoveryPath: dependencies.resolveRecoveryArtifactPath!,
			writeEncryptedArtifact: dependencies.writeEncryptedArtifact,
			idDeriver: dependencies.idDeriver,
			ui: dependencies.restoreReplacementUi!,
			importMode,
			clock: dependencies.clock ?? (() => Date.now()),
		});

		switch (outcome.status) {
			case "canceled":
				dependencies.notify(reportRestoreCanceled());
				return;
			case "authentication-failed":
				dependencies.notify(reportRestoreAuthenticationFailed());
				return;
			case "empty":
				dependencies.notify(reportLocalRestoreEmpty());
				return;
			case "completed":
				if (outcome.reportDisplayFailed) {
					dependencies.notify(reportRestoreReplacementFallback(outcome.report));
				}
				if (outcome.compact) dependencies.notify(reportCompactRestore());
		}
	} catch (error) {
		dependencies.notify(reportRestoreFailure(error, false));
	}
}

/**
 * Exact full-record read: `session.get` supplies the authoritative info and
 * bounded `message.list` pages supply the complete history. Only a verified
 * 404/not-found response is absence; every other exception is unreadable and
 * propagates to the executor's fail-closed readback path.
 */
function createExactSessionRecordReader(
	port: SessionDependencyReadPort,
	policy: SessionCollectionPolicy,
): (sessionID: string) => Promise<SessionRecord | undefined> {
	return async (sessionID: string): Promise<SessionRecord | undefined> => {
		let rawInfo: unknown;
		try {
			rawInfo = await port.getSession(sessionID);
		} catch (error) {
			if (isVerifiedSessionMissing(error)) return undefined;
			throw error;
		}
		if (rawInfo === undefined || rawInfo === null) return undefined;
		let info: unknown;
		try {
			info = snapshotJsonValue(rawInfo, "session.get result");
		} catch {
			throw new Error("session.get returned a non-JSON session info record");
		}
		if (!isRecordValue(info) || info["id"] !== sessionID) {
			throw new Error("session.get returned a different or malformed session id");
		}
		const messages = await collectSessionMessages(port, sessionID, policy, 0);
		return { info: info as JsonObject, messages: [...messages] };
	};
}

/** True only for an explicit 404/not-found signal; never for arbitrary failures. */
function isVerifiedSessionMissing(error: unknown): boolean {
	if (!isRecordValue(error)) return false;
	if (error["status"] === 404) return true;
	const code = error["code"];
	if (code === 404 || code === "404" || code === "not-found" || code === "NotFound") return true;
	return error["name"] === "NotFoundError" || error["name"] === "SessionNotFoundError";
}

/* ------------------------------------------------------------------------- */
/* Raw-argument parsing (no flag syntax; no trimming of path values)         */
/* ------------------------------------------------------------------------- */

/**
 * `/checkpoint` accepts one optional raw argument: the explicit artifact output
 * path. `undefined` or an all-whitespace argument uses the P-15 default
 * `.sessionport/` location; any other argument is trimmed of surrounding
 * whitespace and passed to the P-15 resolver verbatim (no flag parsing, no
 * shell expansion, no quote handling).
 */
/** Flag that asks `/checkpoint` for one self-contained artifact instead of a delta checkpoint. */
export const SELF_CONTAINED_FLAG = "--self-contained";
/** Opt-in lossy checkpoint (owner-approved 2026-12-20): reasoning items are left out. */
export const COMPACT_FLAG = "--compact";

/**
 * `/checkpoint` arguments: optional leading flags (`--self-contained`,
 * `--compact`, in any order, each at most once), then an optional output
 * path (trimmed, used verbatim). Any explicit path also means
 * self-contained: an exported checkpoint must open without this project's
 * store. A path that itself starts with `--` can follow a `--` separator.
 */
export function parseCheckpointArguments(rawInput: string | undefined): {
	readonly explicitOutputPath: string | undefined;
	readonly selfContained: boolean;
	readonly compact: boolean;
} {
	let rest = rawInput?.trim() ?? "";
	let selfContainedFlag = false;
	let compact = false;
	for (;;) {
		const flag = [SELF_CONTAINED_FLAG, COMPACT_FLAG, "--"].find(
			(candidate) => rest === candidate || rest.startsWith(`${candidate} `),
		);
		if (flag === undefined) break;
		rest = rest.slice(flag.length).trim();
		if (flag === "--") break;
		if (flag === SELF_CONTAINED_FLAG) selfContainedFlag = true;
		else compact = true;
	}
	const explicitOutputPath = parseCheckpointOutputArgument(rest);
	return { explicitOutputPath, selfContained: selfContainedFlag || explicitOutputPath !== undefined, compact };
}

export function parseCheckpointOutputArgument(rawInput: string | undefined): string | undefined {
	if (rawInput === undefined) return undefined;
	const trimmed = rawInput.trim();
	return trimmed.length === 0 ? undefined : trimmed;
}

/**
 * `/restore` accepts one optional raw argument: the artifact path. `undefined`
 * or an all-whitespace argument means the bare form (newest checkpoint in the
 * active project's `.sessionport/` directory); any other argument is trimmed
 * of surrounding whitespace and used verbatim (no flag parsing, no shell
 * expansion, no quote handling).
 */
export function parseRestoreArtifactArgument(rawInput: string | undefined): string | undefined {
	if (rawInput === undefined) return undefined;
	const trimmed = rawInput.trim();
	return trimmed.length === 0 ? undefined : trimmed;
}
