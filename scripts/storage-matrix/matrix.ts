/**
 * Phase 0 storage measurement matrix (2026-12-20).
 *
 *   bun run scripts/storage-matrix/matrix.ts <step> [--sessions N] [--out DIR]
 *
 * Steps (each writes `<out>/<step>.json`; run them in separate processes so
 * each one's peak RSS is its own):
 *   full-gzip    real collector -> streaming serializer -> real crypto
 *                container (experimental profile, gzip-6) -> real atomic file
 *                write; then a real authenticated open for read-back timing.
 *   lossless     Brotli q9/q11 and zstd 3/19 over the same serialized stream,
 *                with compress/decompress time; artifact size is the compressed
 *                size plus the EXACT envelope overhead of the current framing
 *                (72-byte header + 21 bytes per 64 KiB frame), because the
 *                container has no Brotli/zstd compression id yet.
 *   compact      lossy variants: no reasoning; no reasoning + tool output
 *                truncation at 8 KiB and 32 KiB. gzip-6 via the real container,
 *                Brotli q9 computed as above.
 *   retention    since-compaction and roots retention through the real
 *                retention port, real container (gzip-6).
 *   delta        prototype content-addressed chunk store (see delta.ts).
 *
 * Nothing here reads a real OpenCode database or a real checkpoint. Every
 * input is the seeded synthetic fixture in `fixture.ts`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { brotliCompressSync, brotliDecompressSync, constants, gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { createSubagentRetentionPort } from "../../src/tui/adapters/session-retention.ts";
import type { CheckpointPayload, JsonObject } from "../../src/core/contracts/index.ts";
import { createFixturePort, DEFAULT_FIXTURE, generateFixture } from "./fixture.ts";
import { runDeltaMatrix } from "./delta.ts";
import {
	collectAll,
	envelopeOverhead,
	MEASUREMENT_COLLECTION_POLICY,
	mib,
	REPO_ROOT,
	rssMiB,
	sealAndWrite,
	seconds,
	serializeToBuffer,
} from "./common.ts";

const MIB = 1024 * 1024;

function contentMix(payload: CheckpointPayload) {
	let tool = 0, reasoning = 0, text = 0, messages = 0, childSessions = 0, childBytes = 0, total = 0;
	for (const record of payload.sessions) {
		const sessionBytes = Buffer.byteLength(JSON.stringify(record));
		total += sessionBytes;
		if (typeof record.info["parentID"] === "string") {
			childSessions += 1;
			childBytes += sessionBytes;
		}
		for (const message of record.messages) {
			messages += 1;
			const content = message["content"];
			if (!Array.isArray(content)) continue;
			for (let index = 0; index < content.length; index++) {
				const part = content[index] as JsonObject;
				const size = Buffer.byteLength(JSON.stringify(part));
				if (part["type"] === "tool") tool += size;
				else if (part["type"] === "reasoning") reasoning += size;
				else if (part["type"] === "text") text += size;
			}
		}
	}
	return {
		sessions: payload.sessions.length,
		childSessions,
		messages,
		childByteShare: Number((childBytes / total).toFixed(3)),
		toolMiB: mib(tool),
		reasoningMiB: mib(reasoning),
		textMiB: mib(text),
		otherMiB: mib(total - tool - reasoning - text),
	};
}

function brotli(buffer: Buffer, quality: number) {
	const started = performance.now();
	const out = brotliCompressSync(buffer, {
		params: {
			[constants.BROTLI_PARAM_QUALITY]: quality,
			[constants.BROTLI_PARAM_SIZE_HINT]: buffer.byteLength,
			[constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
		},
	});
	const compressSeconds = seconds(started);
	const dStarted = performance.now();
	const back = brotliDecompressSync(out);
	const decompressSeconds = seconds(dStarted);
	if (!back.equals(buffer)) throw new Error("brotli round trip mismatch");
	return { compressedBytes: out.byteLength, compressSeconds, decompressSeconds };
}

function zstd(buffer: Buffer, level: number) {
	const started = performance.now();
	const out = zstdCompressSync(buffer, { params: { [constants.ZSTD_c_compressionLevel]: level } });
	const compressSeconds = seconds(started);
	const dStarted = performance.now();
	const back = zstdDecompressSync(out);
	const decompressSeconds = seconds(dStarted);
	if (!back.equals(buffer)) throw new Error("zstd round trip mismatch");
	return { compressedBytes: out.byteLength, compressSeconds, decompressSeconds };
}

function codecRow(label: string, payloadBytes: number, result: { compressedBytes: number; compressSeconds: number; decompressSeconds: number }, gzipArtifact: number) {
	const artifactBytes = result.compressedBytes + envelopeOverhead(result.compressedBytes);
	const gib = payloadBytes / (1024 * MIB);
	return {
		label,
		compressedMiB: mib(result.compressedBytes),
		artifactMiB: mib(artifactBytes),
		ratio: Number((payloadBytes / result.compressedBytes).toFixed(3)),
		vsGzip6Percent: Number(((1 - artifactBytes / gzipArtifact) * 100).toFixed(1)),
		compressSeconds: result.compressSeconds,
		compressSecondsPerGiB: Number((result.compressSeconds / gib).toFixed(1)),
		decompressSeconds: result.decompressSeconds,
		decompressSecondsPerGiB: Number((result.decompressSeconds / gib).toFixed(1)),
	};
}

/* ------------------------------------------------------- lossy transforms */

export const TRUNCATION_MARKER = (original: number, kept: number) =>
	`\n[sessionport: tool output truncated, ${original} bytes originally, ${kept} kept]\n`;

/** Returns a new payload with reasoning items removed and tool texts above `threshold` cut to head+tail. */
export function compactPayload(payload: CheckpointPayload, options: { dropReasoning: boolean; toolThreshold?: number }) {
	let reasoningItems = 0, reasoningBytes = 0, toolItems = 0, toolBytesSaved = 0;
	const sessions = payload.sessions.map((record) => ({
		info: record.info,
		messages: record.messages.map((message) => {
			const content = message["content"];
			if (!Array.isArray(content)) return message;
			const parts: unknown[] = [];
			for (let index = 0; index < content.length; index++) {
				const part = content[index] as JsonObject;
				if (options.dropReasoning && part["type"] === "reasoning") {
					reasoningItems += 1;
					reasoningBytes += Buffer.byteLength(JSON.stringify(part));
					continue;
				}
				if (options.toolThreshold !== undefined && part["type"] === "tool") {
					const state = part["state"] as JsonObject | undefined;
					const stateContent = state?.["content"];
					if (Array.isArray(stateContent)) {
						let changed = false;
						const nextContent = [] as unknown[];
						for (let j = 0; j < stateContent.length; j++) {
							const item = stateContent[j] as JsonObject;
							const text = item["text"];
							const limit = options.toolThreshold;
							if (typeof text === "string" && Buffer.byteLength(text) > limit) {
								const half = Math.floor(limit / 2);
								const kept = text.slice(0, half) + TRUNCATION_MARKER(Buffer.byteLength(text), limit) + text.slice(-half);
								toolBytesSaved += Buffer.byteLength(text) - Buffer.byteLength(kept);
								nextContent.push({ ...item, text: kept });
								changed = true;
							} else nextContent.push(item);
						}
						if (changed) {
							toolItems += 1;
							parts.push({ ...part, state: { ...state, content: nextContent } });
							continue;
						}
					}
				}
				parts.push(part);
			}
			return { ...message, content: parts } as JsonObject;
		}),
	}));
	return {
		payload: { sessions } as CheckpointPayload,
		stats: { reasoningItems, reasoningMiB: mib(reasoningBytes), toolItemsTruncated: toolItems, toolMiBSaved: mib(toolBytesSaved) },
	};
}

/* ------------------------------------------------------------------ steps */

async function main() {
	const args = process.argv.slice(2);
	const step = args[0];
	const flag = (name: string, fallback: string) => {
		const index = args.indexOf(name);
		return index === -1 ? fallback : args[index + 1]!;
	};
	const sessions = Number(flag("--sessions", String(DEFAULT_FIXTURE.sessions)));
	const out = resolve(flag("--out", join(REPO_ROOT, ".storage-matrix-out")));
	mkdirSync(out, { recursive: true });
	const work = mkdtempSync(join(tmpdir(), "sessionport-matrix-"));
	const fixture = generateFixture(REPO_ROOT, { ...DEFAULT_FIXTURE, sessions });
	const result: Record<string, unknown> = {
		step,
		fixture: { ...fixture.options, generatorVersion: 1 },
		environment: {
			runtime: `bun ${Bun.version}`,
			platform: `${process.platform} ${process.arch}`,
			cpus: navigator.hardwareConcurrency,
			date: new Date().toISOString(),
		},
	};
	try {
		const started = performance.now();
		if (step === "full-gzip") {
			const payload = await collectAll(createFixturePort(fixture), fixture.projectID);
			result["collectSeconds"] = seconds(started);
			result["mix"] = contentMix(payload);
			const serialized = await serializeToBuffer(payload);
			result["payloadMiB"] = mib(serialized.byteLength);
			result["gzip6SingleStreamMiB"] = mib(gzipSync(serialized, { level: 6 }).byteLength);
			result["gzip9SingleStreamMiB"] = mib(gzipSync(serialized, { level: 9 }).byteLength);
			const sealed = await sealAndWrite(payload, work, "full.sessionport");
			result["artifact"] = { ...sealed, path: undefined, artifactMiB: mib(sealed.artifactBytes) };
			if (sealed.openedPayloadBytes !== serialized.byteLength) throw new Error("open size mismatch");
		} else if (step === "lossless") {
			const payload = await collectAll(createFixturePort(fixture), fixture.projectID);
			const serialized = await serializeToBuffer(payload);
			const gzipStarted = performance.now();
			const gz = gzipSync(serialized, { level: 6 });
			const gzipSeconds = seconds(gzipStarted);
			const gzipArtifact = gz.byteLength + envelopeOverhead(gz.byteLength);
			const rows = [codecRow("gzip-6 (current)", serialized.byteLength, { compressedBytes: gz.byteLength, compressSeconds: gzipSeconds, decompressSeconds: 0 }, gzipArtifact)];
			for (const quality of [5, 9, 11]) {
				rows.push(codecRow(`brotli-${quality}`, serialized.byteLength, brotli(serialized, quality), gzipArtifact));
				console.error(`brotli-${quality} done`);
			}
			for (const level of [3, 19]) rows.push(codecRow(`zstd-${level}`, serialized.byteLength, zstd(serialized, level), gzipArtifact));
			result["payloadMiB"] = mib(serialized.byteLength);
			result["rows"] = rows;
		} else if (step === "compact") {
			const payload = await collectAll(createFixturePort(fixture), fixture.projectID);
			const variants = [
				{ label: "lossless (reference)", dropReasoning: false },
				{ label: "no reasoning", dropReasoning: true },
				{ label: "no reasoning + tool > 32 KiB truncated", dropReasoning: true, toolThreshold: 32 * 1024 },
				{ label: "no reasoning + tool > 8 KiB truncated", dropReasoning: true, toolThreshold: 8 * 1024 },
				{ label: "tool > 8 KiB truncated only", dropReasoning: false, toolThreshold: 8 * 1024 },
			];
			const rows = [];
			for (const variant of variants) {
				const { payload: compacted, stats } = compactPayload(payload, variant);
				const serialized = await serializeToBuffer(compacted);
				const sealed = await sealAndWrite(compacted, work, `${rows.length}.sessionport`);
				const br9 = brotli(serialized, 9);
				rows.push({
					label: variant.label,
					...stats,
					payloadMiB: mib(serialized.byteLength),
					gzip6ArtifactMiB: mib(sealed.artifactBytes),
					brotli9ArtifactMiB: mib(br9.compressedBytes + envelopeOverhead(br9.compressedBytes)),
				});
				console.error(`${variant.label} done`);
			}
			result["rows"] = rows;
		} else if (step === "retention") {
			const rows = [];
			for (const mode of ["since-compaction", "roots"] as const) {
				const retention = await createSubagentRetentionPort({
					readPort: createFixturePort(fixture),
					projectID: fixture.projectID,
					policy: MEASUREMENT_COLLECTION_POLICY,
					mode,
					maxSubagentSessions: null,
					...(mode === "roots" ? { maxRootSessions: 2 } : {}),
				});
				const payload = await collectAll(retention.port as ReturnType<typeof createFixturePort>, fixture.projectID);
				const serialized = await serializeToBuffer(payload);
				const sealed = await sealAndWrite(payload, work, `${mode}.sessionport`);
				const br9 = brotli(serialized, 9);
				rows.push({
					mode,
					keptSessions: retention.summary.keptSessionCount,
					excludedSessions: retention.summary.excludedSessionCount,
					payloadMiB: mib(serialized.byteLength),
					gzip6ArtifactMiB: mib(sealed.artifactBytes),
					brotli9ArtifactMiB: mib(br9.compressedBytes + envelopeOverhead(br9.compressedBytes)),
				});
			}
			result["rows"] = rows;
		} else if (step === "delta") {
			result["delta"] = await runDeltaMatrix(fixture, work);
		} else {
			throw new Error(`unknown step ${step}`);
		}
		result["totalSeconds"] = seconds(started);
		result["peakRssMiB"] = rssMiB();
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
	writeFileSync(join(out, `${step}-${sessions}.json`), `${JSON.stringify(result, null, 2)}\n`);
	console.log(JSON.stringify(result, null, 2));
}

if (import.meta.main) await main();
