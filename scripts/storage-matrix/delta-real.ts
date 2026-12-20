/**
 * Measures the shipped format v2 implementation (not the Phase 0 prototype)
 * on the synthetic history: day 0 full, then +1, +7 and +30 days, each through
 * the real `runCheckpointFlow` with `writeDeltaChunks`, the real experimental
 * profile (Brotli-9, Argon2id ops 2 / 128 MiB), and the real atomic writer,
 * then a real delta-aware restore open compared byte for byte with the
 * serializer. A self-contained Brotli artifact is written beside each for
 * comparison.
 *
 *   bun run scripts/storage-matrix/delta-real.ts [--target BYTES] [--out DIR]
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createCheckpointCryptoFactory } from "../../src/core/crypto/index.ts";
import { serializeCheckpointPayload } from "../../src/core/sessions/index.ts";
import { runCheckpointFlow } from "../../src/tui/orchestration/checkpoint.ts";
import { createDeltaAwareCryptoFactory, writeDeltaChunks } from "../../src/tui/orchestration/delta-checkpoint.ts";
import { listStoreFiles, storeDirectoryFor } from "../../src/tui/artifacts/chunk-store.ts";
import { readEncryptedArtifact, resolveCheckpointOutputPath, writeEncryptedArtifact } from "../../src/tui/artifacts/files.ts";
import {
	EXPERIMENTAL_CRYPTO_POLICY,
	EXPERIMENTAL_CRYPTO_POLICY_DEFINITION,
	EXPERIMENTAL_DELTA_STORE_SETTINGS,
} from "../../src/tui/wiring/experimental-profile.ts";
import type { ByteSource } from "../../src/core/contracts/index.ts";
import { createFixturePort, DEFAULT_FIXTURE, generateFixture } from "./fixture.ts";
import { collectAll, MEASUREMENT_COLLECTION_POLICY, mib, REPO_ROOT, rssMiB, seconds } from "./common.ts";

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
	const index = args.indexOf(name);
	return index === -1 ? fallback : args[index + 1]!;
};
const target = Number(flag("--target", String(256 * 1024)));
const out = resolve(flag("--out", join(REPO_ROOT, ".storage-matrix-out")));
mkdirSync(out, { recursive: true });

const fixture = generateFixture(REPO_ROOT, DEFAULT_FIXTURE);
const project = mkdtempSync(join(tmpdir(), "sessionport-delta-real-"));
const exportDir = mkdtempSync(join(tmpdir(), "sessionport-delta-real-export-"));
const password = () => new TextEncoder().encode("storage-matrix-synthetic-password");
const settings = { ...EXPERIMENTAL_DELTA_STORE_SETTINGS, targetChunkBytes: target };
const factory = await createCheckpointCryptoFactory([EXPERIMENTAL_CRYPTO_POLICY_DEFINITION]);
const day = 86_400_000;
const day0 = fixture.options.endTime - 30 * day;
const cutoffs = [
	{ label: "day 0 (full)", at: day0 },
	{ label: "+1 day", at: day0 + day },
	{ label: "+7 days", at: day0 + 7 * day },
	{ label: "+30 days", at: day0 + 30 * day },
];
const rows = [];
try {
	for (let index = 0; index < cutoffs.length; index++) {
		const cutoff = cutoffs[index]!;
		const port = createFixturePort(fixture, cutoff.at);
		const flowBase = {
			projectID: fixture.projectID,
			policy: MEASUREMENT_COLLECTION_POLICY,
			cryptoFactory: factory,
			cryptoPolicy: EXPERIMENTAL_CRYPTO_POLICY,
			resolveCheckpointOutputPath,
			writeEncryptedArtifact,
			requestPassword: async () => password(),
		};
		const started = performance.now();
		const delta = await runCheckpointFlow(port, {
			...flowBase,
			projectDirectory: project,
			explicitOutputPath: join(project, ".sessionport", `checkpoint-${index}.sessionport`),
			writeDelta: (payload, pw, artifactPath) => writeDeltaChunks(payload, pw, join(artifactPath, ".."), settings),
		});
		const deltaSeconds = seconds(started);
		if (delta.status !== "written" || delta.delta === undefined) throw new Error("delta checkpoint not written");
		const fullStarted = performance.now();
		const full = await runCheckpointFlow(createFixturePort(fixture, cutoff.at), {
			...flowBase,
			projectDirectory: exportDir,
			explicitOutputPath: join(exportDir, `full-${index}.sessionport`),
		});
		const fullSeconds = seconds(fullStarted);
		if (full.status !== "written") throw new Error("full checkpoint not written");

		const paths = new WeakMap<object, string>();
		const aware = createDeltaAwareCryptoFactory(factory, (source) => paths.get(source), settings);
		const source: ByteSource = readEncryptedArtifact(delta.artifactPath);
		paths.set(source, delta.artifactPath);
		const restoreStarted = performance.now();
		const opened = await (await aware.create(EXPERIMENTAL_CRYPTO_POLICY)).openAndStage(source, password());
		const restoreSeconds = seconds(restoreStarted);
		const expected = serializeCheckpointPayload(await collectAll(createFixturePort(fixture, cutoff.at), fixture.projectID));
		const exact = Buffer.from(opened.bytes).equals(Buffer.from(expected));
		if (!exact) throw new Error(`restore mismatch at ${cutoff.label}`);
		const store = await listStoreFiles(storeDirectoryFor(join(project, ".sessionport")));
		const storeBytes = store.chunks.reduce((total, chunk) => total + chunk.bytes, 0);
		rows.push({
			checkpoint: cutoff.label,
			sessions: delta.sessionCount,
			payloadMiB: mib(expected.byteLength),
			chunksReferenced: delta.delta.chunksReferenced,
			chunksWritten: delta.delta.chunksWritten,
			chunkMiBWritten: mib(delta.delta.bytesWritten),
			manifestMiB: mib(delta.encryptedBytes),
			writtenThisCheckpointMiB: mib(delta.delta.bytesWritten + delta.encryptedBytes),
			deltaSeconds,
			selfContainedBrotliMiB: mib(full.encryptedBytes),
			selfContainedSeconds: fullSeconds,
			storeChunkMiB: mib(storeBytes),
			storeChunkFiles: store.chunks.length,
			restoreSeconds,
			restoreByteExact: exact,
		});
		console.error(`${cutoff.label} done`);
	}
} finally {
	rmSync(project, { recursive: true, force: true });
	rmSync(exportDir, { recursive: true, force: true });
}
const result = {
	step: "delta-real",
	targetChunkBytes: target,
	environment: { runtime: `bun ${Bun.version}`, platform: `${process.platform} ${process.arch}`, date: new Date().toISOString() },
	rows,
	peakRssMiB: rssMiB(),
};
writeFileSync(join(out, `delta-real-${target}.json`), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
