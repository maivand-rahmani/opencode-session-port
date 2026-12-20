/**
 * Store cleanup and the store lock (2026-12-20, review of pull request #1):
 * cleanup never plans or deletes while a checkpoint is writing to the store.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import sodium from "libsodium-wrappers-sumo";
import { createCheckpointCryptoFactory } from "../../../src/core/crypto/index.ts";
import { writeDeltaChunks } from "../../../src/tui/orchestration/delta-checkpoint.ts";
import { runStoreCleanup } from "../../../src/tui/wiring/store-cleanup.ts";
import { testOnlyPolicy } from "../../core/crypto/test-only-support.ts";

const roots: string[] = [];
afterAll(async () => {
	for (const root of roots) await rm(root, { recursive: true, force: true });
});

test("while a checkpoint holds the store lock, cleanup asks for nothing, deletes nothing and says why", async () => {
	await sodium.ready;
	const projectDirectory = await mkdtemp(path.join(tmpdir(), "sessionport-cleanup-test-"));
	roots.push(projectDirectory);
	const checkpointDirectory = path.join(projectDirectory, ".sessionport");
	await mkdir(checkpointDirectory);
	const writing = await writeDeltaChunks(
		{ sessions: [{ info: { id: "ses_a", projectID: "p" }, messages: [{ id: "m1", type: "user", text: "hello" }] }] },
		new TextEncoder().encode("pw"),
		checkpointDirectory,
		{
			kdf: { profileCode: 241, opsLimit: sodium.crypto_pwhash_OPSLIMIT_MIN, memLimit: sodium.crypto_pwhash_MEMLIMIT_MIN },
			maxChunkPlaintextBytes: 1 << 20,
		},
	);
	const notifications: Array<{ title: string; message: string; variant: string }> = [];
	let passwordRequests = 0;
	let confirms = 0;
	try {
		await runStoreCleanup({
			projectDirectory,
			cryptoFactory: await createCheckpointCryptoFactory([await testOnlyPolicy()]),
			requestPassword: async () => {
				passwordRequests += 1;
				return new TextEncoder().encode("pw");
			},
			confirm: async () => {
				confirms += 1;
				return true;
			},
			notify: (notification) => notifications.push(notification),
		});
	} finally {
		await writing.release();
	}
	expect(passwordRequests).toBe(0);
	expect(confirms).toBe(0);
	expect(notifications).toHaveLength(1);
	expect(notifications[0]!.message).toContain("a SessionPort checkpoint is writing to this project's store right now");
	expect(notifications[0]!.message).toContain("Nothing was deleted.");
});
