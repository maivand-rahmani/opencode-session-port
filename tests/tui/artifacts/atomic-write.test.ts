/**
 * Atomic publish behavior of `writeEncryptedArtifact` (2026-12-20):
 * temporary same-directory file, fsync, read-back verification, and a
 * no-overwrite publish. Synthetic bytes only; no crypto, host, or password.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	PARTIAL_SUFFIX,
	planCheckpointCleanup,
	resolveLatestCheckpointArtifact,
	writeEncryptedArtifact,
} from "../../../src/tui/artifacts/files.ts";

const createdRoots: string[] = [];

async function makeProject(): Promise<{ project: string; directory: string }> {
	const project = await mkdtemp(path.join(tmpdir(), "sessionport-atomic-test-"));
	createdRoots.push(project);
	const directory = path.join(project, ".sessionport");
	await mkdir(directory);
	return { project, directory };
}

afterAll(async () => {
	for (const root of createdRoots) await rm(root, { recursive: true, force: true });
});

async function* source(chunks: readonly Uint8Array[], failAfter?: number): AsyncGenerator<Uint8Array> {
	let index = 0;
	for (const chunk of chunks) {
		if (failAfter !== undefined && index === failAfter) throw new Error("source failed mid-stream");
		yield chunk;
		index += 1;
	}
}

const bytes = (length: number, seed: number) => Uint8Array.from({ length }, (_, index) => (index * 31 + seed) & 0xff);

describe("atomic artifact publish", () => {
	test("publishes the exact bytes under the final name and leaves no temporary file", async () => {
		const { directory } = await makeProject();
		const target = path.join(directory, "checkpoint-a.sessionport");
		const chunks = [bytes(70_000, 1), bytes(3, 2), bytes(65_536, 3)];
		const written = await writeEncryptedArtifact(target, source(chunks));
		expect(written).toBe(70_000 + 3 + 65_536);
		const stored = new Uint8Array(await readFile(target));
		expect(stored.byteLength).toBe(written);
		expect(stored.subarray(0, 70_000)).toEqual(chunks[0]!);
		expect(await readdir(directory)).toEqual(["checkpoint-a.sessionport"]);
	});

	test("a source failure mid-stream leaves neither the final name nor a temporary file", async () => {
		const { directory } = await makeProject();
		const target = path.join(directory, "checkpoint-b.sessionport");
		await expect(writeEncryptedArtifact(target, source([bytes(10, 1), bytes(10, 2), bytes(10, 3)], 2))).rejects.toThrow(
			"source failed mid-stream",
		);
		expect(await readdir(directory)).toEqual([]);
	});

	test("never replaces an existing artifact, even one that appears after the early check", async () => {
		const { directory } = await makeProject();
		const target = path.join(directory, "checkpoint-c.sessionport");
		await writeFile(target, "existing");
		await expect(writeEncryptedArtifact(target, source([bytes(8, 1)]))).rejects.toMatchObject({ code: "EEXIST" });
		expect(await readFile(target, "utf8")).toBe("existing");

		// The name appears while the write is in progress: the publish step
		// itself must refuse, not only the early check.
		const raced = path.join(directory, "checkpoint-d.sessionport");
		async function* racingSource(): AsyncGenerator<Uint8Array> {
			yield bytes(8, 1);
			await writeFile(raced, "someone else");
			yield bytes(8, 2);
		}
		await expect(writeEncryptedArtifact(raced, racingSource())).rejects.toMatchObject({ code: "EEXIST" });
		expect(await readFile(raced, "utf8")).toBe("someone else");
		expect((await readdir(directory)).filter((name) => name.includes(PARTIAL_SUFFIX))).toEqual([]);
	});

	test("a temporary file left by a killed writer is never discovered or offered for cleanup", async () => {
		const { project, directory } = await makeProject();
		await writeFile(path.join(directory, "checkpoint-old.sessionport"), "complete");
		await writeFile(path.join(directory, `checkpoint-new.sessionport${PARTIAL_SUFFIX}0a1b2c3d4e5f`), "partial");
		expect(await resolveLatestCheckpointArtifact({ projectDirectory: project })).toBe(
			path.join(directory, "checkpoint-old.sessionport"),
		);
		const plan = await planCheckpointCleanup({ projectDirectory: project });
		expect(plan.older).toEqual([]);
	});

	test("killing the writing process mid-stream leaves no file under the final name", async () => {
		const { directory } = await makeProject();
		const target = path.join(directory, "checkpoint-killed.sessionport");
		const modulePath = path.resolve(import.meta.dir, "../../../src/tui/artifacts/files.ts");
		// The child writes a few chunks, then exits abruptly from inside the
		// source (as a crash or kill would), before the writer can publish.
		const script = `
			import { writeEncryptedArtifact } from ${JSON.stringify(modulePath)};
			async function* src() {
				for (let i = 0; i < 4; i++) yield new Uint8Array(65536).fill(i);
				process.kill(process.pid, "SIGKILL");
				yield new Uint8Array(1);
			}
			await writeEncryptedArtifact(${JSON.stringify(target)}, src());
		`;
		const child = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
		expect(child.status === 0).toBe(false);
		const names = await readdir(directory);
		expect(names.includes("checkpoint-killed.sessionport")).toBe(false);
		// Whatever is left is a temporary name that scans ignore.
		for (const name of names) expect(name.includes(PARTIAL_SUFFIX)).toBe(true);
	});
});
