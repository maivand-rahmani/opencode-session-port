/**
 * Checkpoint scale reproduction (Phase 0, 2026-12-20).
 *
 *   bun run scripts/storage-matrix/scale.ts --sessions N [--mode all|since-compaction] [--caps product|open] [--out DIR]
 *
 * Runs the product checkpoint sequence from `wiring/composition.ts` on the
 * synthetic fixture: real retention port -> real `runCheckpointFlow` -> real
 * experimental collection policy -> real crypto container -> real
 * `resolveCheckpointOutputPath` and `writeEncryptedArtifact` into a temp
 * project directory. The only fakes are the host read port (fixture) and the
 * password provider (fixed test password). Run one size per process so the
 * reported peak RSS belongs to that size.
 *
 * `--caps open` replaces the collection and crypto caps with very large ones
 * so the run shows how far the current pipeline gets on memory alone.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createCheckpointCryptoFactory } from "../../src/core/crypto/index.ts";
import { runCheckpointFlow } from "../../src/tui/orchestration/checkpoint.ts";
import { createSubagentRetentionPort } from "../../src/tui/adapters/session-retention.ts";
import { resolveCheckpointOutputPath, writeEncryptedArtifact } from "../../src/tui/artifacts/files.ts";
import { reportCheckpointFailure } from "../../src/tui/wiring/reports.ts";
import { runCheckpointPreflight } from "../../src/tui/orchestration/checkpoint-preflight.ts";
import { statfs } from "node:fs/promises";
import {
	EXPERIMENTAL_COLLECTION_POLICY,
	EXPERIMENTAL_CRYPTO_POLICY,
	EXPERIMENTAL_CRYPTO_POLICY_DEFINITION,
} from "../../src/tui/wiring/experimental-profile.ts";
import type { ByteSource } from "../../src/core/contracts/index.ts";
import { createFixturePort, DEFAULT_FIXTURE, generateFixture } from "./fixture.ts";
import { MEASUREMENT_COLLECTION_POLICY, mib, REPO_ROOT, rssMiB, seconds } from "./common.ts";

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
	const index = args.indexOf(name);
	return index === -1 ? fallback : args[index + 1]!;
};
const sessions = Number(flag("--sessions", "250"));
const mode = flag("--mode", "all") as "all" | "since-compaction";
const caps = flag("--caps", "product") as "product" | "open";
/** `--preflight` injects the product preflight (exact size and disk checks before the password). */
const withPreflight = args.includes("--preflight");
const out = resolve(flag("--out", join(REPO_ROOT, ".storage-matrix-out")));
mkdirSync(out, { recursive: true });

const collectionPolicy = caps === "open" ? MEASUREMENT_COLLECTION_POLICY : EXPERIMENTAL_COLLECTION_POLICY;
const cryptoDefinition =
	caps === "open"
		? {
				...EXPERIMENTAL_CRYPTO_POLICY_DEFINITION,
				limits: {
					...EXPERIMENTAL_CRYPTO_POLICY_DEFINITION.limits,
					maxArtifactBytes: 16 * 1024 ** 3,
					maxCompressedBytes: 16 * 1024 ** 3,
					maxDecompressedBytes: 16 * 1024 ** 3,
				},
			}
		: EXPERIMENTAL_CRYPTO_POLICY_DEFINITION;

const project = mkdtempSync(join(tmpdir(), "sessionport-scale-"));
let stage = "fixture";
const samples: { stage: string; rssMiB: number; seconds: number }[] = [];
const started = performance.now();
const mark = (next: string) => {
	samples.push({ stage, rssMiB: rssMiB(), seconds: seconds(started) });
	stage = next;
};

const result: Record<string, unknown> = {
	sessions,
	mode,
	caps,
	preflight: withPreflight,
	environment: { runtime: `bun ${Bun.version}`, platform: `${process.platform} ${process.arch}`, date: new Date().toISOString() },
	collectionPolicy,
	cryptoLimits: cryptoDefinition.limits,
};

try {
	const fixture = generateFixture(REPO_ROOT, { ...DEFAULT_FIXTURE, sessions });
	const port = createFixturePort(fixture);
	mark("retention");
	const retention = await createSubagentRetentionPort({
		readPort: port,
		projectID: fixture.projectID,
		policy: collectionPolicy,
		mode,
		maxSubagentSessions: null,
	});
	result["keptSessions"] = retention.summary.keptSessionCount;
	mark("collection");
	const factory = await createCheckpointCryptoFactory([cryptoDefinition]);
	const outcome = await runCheckpointFlow(retention.port, {
		projectID: fixture.projectID,
		projectDirectory: project,
		policy: collectionPolicy,
		cryptoFactory: factory,
		cryptoPolicy: EXPERIMENTAL_CRYPTO_POLICY,
		resolveCheckpointOutputPath,
		writeEncryptedArtifact: async (path: string, source: ByteSource) => {
			mark("seal+write");
			return writeEncryptedArtifact(path, source);
		},
		...(withPreflight
			? {
					preflight: (payload) => {
						mark("preflight");
						return runCheckpointPreflight({
							payload,
							limits: {
								maxDecompressedBytes: cryptoDefinition.limits.maxDecompressedBytes,
								maxArtifactBytes: cryptoDefinition.limits.maxArtifactBytes,
								frameBytes: cryptoDefinition.framing.chunkBytes,
							},
							outputDirectory: project,
							freeBytes: async (directory) => {
								const stats = await statfs(directory);
								return Number(stats.bavail) * Number(stats.bsize);
							},
						});
					},
				}
			: {}),
		requestPassword: async () => {
			mark("password");
			return new TextEncoder().encode("storage-matrix-synthetic-password");
		},
	});
	mark("done");
	result["outcome"] = outcome.status === "written" ? { ...outcome, artifactPath: undefined, artifactMiB: mib(outcome.encryptedBytes) } : outcome;
	result["failed"] = false;
} catch (error) {
	result["failed"] = true;
	result["failingStage"] = stage;
	result["afterPassword"] = samples.some((sample) => sample.stage === "password");
	const record = error as { name?: string; code?: string; message?: string };
	result["error"] = { name: record?.name, code: record?.code, message: String(record?.message).slice(0, 300) };
	result["userFacing"] = reportCheckpointFailure(error);
	mark("failed");
} finally {
	rmSync(project, { recursive: true, force: true });
}
result["stages"] = samples;
result["peakRssMiB"] = rssMiB();
result["totalSeconds"] = seconds(started);
writeFileSync(join(out, `scale-${sessions}-${mode}-${caps}${withPreflight ? "-preflight" : ""}.json`), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
