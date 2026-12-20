/**
 * `writeEncryptedArtifact` on a filesystem without hard links (2026-12-20,
 * review finding on pull request #1): the fallback must never replace a file
 * that another writer created after the existence check. `link` is replaced
 * with one that fails ENOTSUP, optionally after creating a competing file.
 */
import { afterAll, expect, mock, test } from "bun:test";
import * as realFs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

let competitor: { path: string; bytes: Uint8Array } | undefined;
// Bun keeps a module mock for the rest of the test process, so the failing
// `link` is active only while this file's tests run.
let linkUnsupported = true;
const realLink = realFs.link;
mock.module("node:fs/promises", () => ({
	...realFs,
	link: async (existingPath: string, newPath: string) => {
		if (!linkUnsupported) return realLink(existingPath, newPath);
		if (competitor !== undefined) await realFs.writeFile(competitor.path, competitor.bytes);
		throw Object.assign(new Error("ENOTSUP: hard links are not supported"), { code: "ENOTSUP" });
	},
}));

const { PARTIAL_SUFFIX, writeEncryptedArtifact } = await import("../../../src/tui/artifacts/files.ts");

const roots: string[] = [];
afterAll(async () => {
	linkUnsupported = false;
	for (const root of roots) await realFs.rm(root, { recursive: true, force: true });
});

async function directory(): Promise<string> {
	const root = await realFs.mkdtemp(path.join(tmpdir(), "sessionport-nolink-test-"));
	roots.push(root);
	const target = path.join(root, ".sessionport");
	await realFs.mkdir(target);
	return target;
}

async function* bytes(value: Uint8Array): AsyncGenerator<Uint8Array> {
	yield value;
}

test("without hard links, the checkpoint is published by an exclusive copy and the temporary file is removed", async () => {
	competitor = undefined;
	const target = await directory();
	const finalPath = path.join(target, "checkpoint-a.sessionport");
	expect(await writeEncryptedArtifact(finalPath, bytes(Uint8Array.of(1, 2, 3, 4)))).toBe(4);
	expect([...(await realFs.readFile(finalPath))]).toEqual([1, 2, 3, 4]);
	expect((await realFs.readdir(target)).filter((name) => name.includes(PARTIAL_SUFFIX))).toEqual([]);
});

test("a file another writer creates after the existence check is never replaced", async () => {
	const target = await directory();
	const finalPath = path.join(target, "checkpoint-b.sessionport");
	competitor = { path: finalPath, bytes: Uint8Array.of(9, 9, 9) };
	try {
		await expect(writeEncryptedArtifact(finalPath, bytes(Uint8Array.of(1, 2, 3, 4)))).rejects.toMatchObject({ code: "EEXIST" });
	} finally {
		competitor = undefined;
	}
	expect([...(await realFs.readFile(finalPath))]).toEqual([9, 9, 9]);
	expect((await realFs.readdir(target)).filter((name) => name.includes(PARTIAL_SUFFIX))).toEqual([]);
});
