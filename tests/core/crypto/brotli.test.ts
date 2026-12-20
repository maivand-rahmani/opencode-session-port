/**
 * Format v2 compression (2026-12-20): Brotli artifacts (compression id 2)
 * round-trip, keep the same byte caps and strictness as gzip, and gzip
 * artifacts stay readable by a factory whose policy writes Brotli.
 */
import { describe, expect, test } from "bun:test";
import { brotliCompressSync } from "node:zlib";
import { createCheckpointCryptoFactory } from "../../../src/core/crypto/index.ts";
import { collectBrotliBounded } from "../../../src/core/crypto/brotli-stream.ts";
import { CryptoContainerError } from "../../../src/core/crypto/errors.ts";
import { collect, createTestCrypto, parseArtifact, sourceFrom, testOnlyPolicy, utf8 } from "./test-only-support.ts";

const PASSWORD = utf8("synthetic-test-password-brotli");
const PAYLOAD = utf8('{"sessions":[' + Array.from({ length: 400 }, (_, i) => `{"id":"msg_${i}","text":"line ${i % 17}"}`).join(",") + "]}");

async function captureCode(run: () => Promise<unknown>): Promise<string | undefined> {
	try {
		await run();
		return undefined;
	} catch (error) {
		return error instanceof CryptoContainerError ? error.code : `non-container:${String(error)}`;
	}
}

describe("Brotli artifacts (compression id 2)", () => {
	test("seal writes compression id 2 and the artifact opens to the exact bytes", async () => {
		const { crypto } = await createTestCrypto({ codec: "brotli", chunkBytes: 97 });
		const artifact = await collect(await crypto.seal(sourceFrom([PAYLOAD.subarray(0, 100), PAYLOAD.subarray(100)]), PASSWORD));
		expect(parseArtifact(artifact).header[12]).toBe(2);
		const opened = await crypto.openAndStage(sourceFrom([artifact]), PASSWORD);
		expect(Buffer.from(opened.bytes).equals(Buffer.from(PAYLOAD))).toBe(true);
	});

	test("a gzip (id 1) artifact still opens through a factory whose policy writes Brotli", async () => {
		const gzipPolicy = await testOnlyPolicy({ id: "gzip-writer" });
		const brotliPolicy = { ...gzipPolicy, id: "brotli-writer", compression: { codec: "brotli" as const, level: 5 } };
		const gzipFactory = await createCheckpointCryptoFactory([gzipPolicy]);
		const artifact = await collect(await (await gzipFactory.create({ id: "gzip-writer" })).seal(sourceFrom([PAYLOAD]), PASSWORD));
		expect(parseArtifact(artifact).header[12]).toBe(1);
		const brotliFactory = await createCheckpointCryptoFactory([brotliPolicy]);
		const opened = await (await brotliFactory.create({ id: "brotli-writer" })).openAndStage(sourceFrom([artifact]), PASSWORD);
		expect(Buffer.from(opened.bytes).equals(Buffer.from(PAYLOAD))).toBe(true);
	});

	test("the decompressed cap is enforced on seal and on open", async () => {
		const small = await createTestCrypto({ codec: "brotli", maxDecompressedBytes: PAYLOAD.length - 1 });
		expect(await captureCode(async () => collect(await small.crypto.seal(sourceFrom([PAYLOAD]), PASSWORD)))).toBe(
			"decompressed-limit-exceeded",
		);
		const big = await createTestCrypto({ codec: "brotli" });
		const artifact = await collect(await big.crypto.seal(sourceFrom([PAYLOAD]), PASSWORD));
		const reader = await createCheckpointCryptoFactory([
			{ ...big.policy, limits: { ...big.policy.limits, maxDecompressedBytes: PAYLOAD.length - 1 } },
		]);
		expect(await captureCode(() => reader.create({ id: big.policy.id }).then((c) => c.openAndStage(sourceFrom([artifact]), PASSWORD)))).toBe(
			"decompressed-limit-exceeded",
		);
	});

	test("the bounded decoder rejects truncation, trailing bytes, empty input, and the compressed cap", async () => {
		const compressed = brotliCompressSync(PAYLOAD);
		const ok = await collectBrotliBounded(sourceFrom([compressed.subarray(0, 5), compressed.subarray(5)]), 1 << 20, 1 << 20);
		expect(Buffer.from(ok.bytes).equals(Buffer.from(PAYLOAD))).toBe(true);
		expect(ok.compressedBytes).toBe(compressed.length);
		expect(await captureCode(() => collectBrotliBounded(sourceFrom([compressed.subarray(0, compressed.length - 2)]), 1 << 20, 1 << 20))).toBe(
			"brotli-error",
		);
		expect(
			await captureCode(() => collectBrotliBounded(sourceFrom([compressed, Uint8Array.from([1, 2, 3])]), 1 << 20, 1 << 20)),
		).toBe("trailing-data");
		expect(await captureCode(() => collectBrotliBounded(sourceFrom([]), 1 << 20, 1 << 20))).toBe("brotli-error");
		expect(await captureCode(() => collectBrotliBounded(sourceFrom([compressed]), compressed.length - 1, 1 << 20))).toBe(
			"compressed-limit-exceeded",
		);
	});

	test("a tampered compression id fails authentication (the header is in every frame's AAD)", async () => {
		const { crypto } = await createTestCrypto({ codec: "brotli" });
		const artifact = await collect(await crypto.seal(sourceFrom([PAYLOAD]), PASSWORD));
		const tampered = artifact.slice();
		tampered[12] = 1;
		expect(await captureCode(() => crypto.openAndStage(sourceFrom([tampered]), PASSWORD))).toBe("authentication-failed");
		tampered[12] = 3;
		expect(await captureCode(() => crypto.openAndStage(sourceFrom([tampered]), PASSWORD))).toBe("unsupported-algorithm");
	});
});
