/**
 * Store cleanup (format v2 GC), run from the settings "clean up checkpoints"
 * action after the existing older-checkpoint cleanup.
 *
 * Sequence: nothing happens unless `<project>/.sessionport/store` exists ->
 * ask for the store password -> dry-run plan (opens every delta checkpoint to
 * collect the chunks it uses; refuses if any cannot be opened) -> show the
 * exact counts and bytes that would be deleted -> delete only after the user
 * confirms. Canceling at the password or the confirmation deletes nothing.
 * The store lock is held from before the password prompt until the deletion
 * ends; if a checkpoint holds it, cleanup stops and says so.
 */
import * as path from "node:path";
import type { CheckpointCryptoFactory } from "../../core/contracts/index.ts";
import { acquireStoreLock, deleteStoreFiles, readStoreHeader, storeDirectoryFor } from "../artifacts/chunk-store.ts";
import { DeltaStoreError } from "../../core/store/delta.ts";
import { readEncryptedArtifact } from "../artifacts/files.ts";
import { planStoreGc, StoreGcError } from "../orchestration/delta-checkpoint.ts";
import { EXPERIMENTAL_CRYPTO_POLICY, EXPERIMENTAL_MAX_PASSWORD_BYTES } from "./experimental-profile.ts";

export interface StoreCleanupDependencies {
	readonly projectDirectory: string;
	/** The plain container factory (not the delta-aware one): GC needs manifest bytes. */
	readonly cryptoFactory: CheckpointCryptoFactory;
	readonly requestPassword: (purpose: "restore", maxPasswordBytes: number) => Promise<Uint8Array | undefined>;
	readonly confirm: (input: { readonly title: string; readonly message: string }) => Promise<boolean>;
	readonly notify: (notification: { readonly title: string; readonly message: string; readonly variant: "info" | "success" | "warning" | "error" }) => void;
}

const MIB = 1024 * 1024;
const TITLE = "Checkpoint store cleanup";

export async function runStoreCleanup(dependencies: StoreCleanupDependencies): Promise<void> {
	const checkpointDirectory = path.join(dependencies.projectDirectory, ".sessionport");
	const storeDirectory = storeDirectoryFor(checkpointDirectory);
	if ((await readStoreHeader(storeDirectory)) === undefined) return;
	// Held from planning through deletion, so no checkpoint can write chunks
	// that this plan would count as unused before its manifest exists.
	let release: () => Promise<void>;
	try {
		release = await acquireStoreLock(storeDirectory, "cleanup");
	} catch (error) {
		if (!(error instanceof DeltaStoreError) || error.code !== "store-busy") throw error;
		dependencies.notify({
			title: TITLE,
			message: "Store cleanup was not run because a SessionPort checkpoint is writing to this project's store right now. Try again when it finishes. Nothing was deleted.",
			variant: "warning",
		});
		return;
	}
	try {
		await cleanupLocked(dependencies, checkpointDirectory);
	} finally {
		await release();
	}
}

async function cleanupLocked(dependencies: StoreCleanupDependencies, checkpointDirectory: string): Promise<void> {
	const password = await dependencies.requestPassword("restore", EXPERIMENTAL_MAX_PASSWORD_BYTES);
	if (password === undefined) return;
	let plan;
	try {
		const crypto = await dependencies.cryptoFactory.create(EXPERIMENTAL_CRYPTO_POLICY);
		plan = await planStoreGc({
			checkpointDirectory,
			openArtifact: (file) => crypto.openAndStage(readEncryptedArtifact(file), password),
		});
	} catch (error) {
		dependencies.notify({
			title: TITLE,
			message:
				error instanceof StoreGcError
					? `Store cleanup was not run: ${error.artifactName} could not be opened with this password, so the chunks it uses cannot be confirmed. Nothing was deleted.`
					: "Store cleanup could not plan its changes. Nothing was deleted.",
			variant: "warning",
		});
		return;
	} finally {
		password.fill(0);
	}
	const files = [...plan.unreferenced, ...plan.partials];
	if (files.length === 0) {
		dependencies.notify({
			title: TITLE,
			message: `Every chunk in the store is used by the ${plan.deltaCheckpoints} remaining delta checkpoint${plan.deltaCheckpoints === 1 ? "" : "s"}. Nothing to delete.`,
			variant: "info",
		});
		return;
	}
	const confirmed = await dependencies.confirm({
		title: "Delete unused store data?",
		message:
			`Delete ${plan.unreferenced.length} unused chunk${plan.unreferenced.length === 1 ? "" : "s"} and ` +
			`${plan.partials.length} leftover temporary file${plan.partials.length === 1 ? "" : "s"} ` +
			`(${(plan.reclaimableBytes / MIB).toFixed(1)} MiB) from .sessionport? ` +
			`The ${plan.deltaCheckpoints} remaining delta checkpoint${plan.deltaCheckpoints === 1 ? "" : "s"} keep every chunk they use. This cannot be undone.`,
	});
	if (!confirmed) return;
	const deleted = await deleteStoreFiles(checkpointDirectory, files.map((file) => file.path));
	dependencies.notify({
		title: TITLE,
		message: `Deleted ${deleted} unused store file${deleted === 1 ? "" : "s"}.`,
		variant: "success",
	});
}
