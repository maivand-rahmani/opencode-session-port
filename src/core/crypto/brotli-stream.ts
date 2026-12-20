/**
 * Brotli compression for the container (format v2, owner-approved
 * 2026-12-20: compression id 2 = Brotli, written at quality 9).
 *
 * Uses `node:zlib`'s built-in Brotli, so no new dependency and no native
 * `.node` binary. Measured on the 2026-12-20 storage matrix: 28% smaller than
 * gzip-6 at quality 9 (~190 s/GiB to compress, ~4 s/GiB to decompress).
 *
 * The bounded decoder mirrors `collectGunzipBounded`: it enforces the
 * compressed-input cap before accepting each chunk, the decompressed-output
 * cap while decoding, rejects a truncated stream, and rejects bytes after the
 * end of the Brotli stream (Node's decoder silently ignores them, so the
 * consumed-input count is compared with the input that was fed). Borrowed
 * input chunks are copied before they are handed to the decoder because the
 * producer may zero them as soon as it is advanced. Failures return nothing.
 */
/// <reference types="node" />
import { Readable } from "node:stream";
import { constants, createBrotliCompress, createBrotliDecompress } from "node:zlib";
import type { ByteSource } from "../contracts/crypto.ts";
import { CryptoContainerError } from "./errors.ts";
import { bestEffortZeroAll, concatChunks } from "./zero.ts";

/** Brotli quality used when a policy names Brotli without a level. */
export const DEFAULT_BROTLI_QUALITY = 9;

/** Streams `source` through a Brotli encoder at `quality` (0..11). */
export async function* compressBrotliStream(source: ByteSource, quality: number): AsyncGenerator<Uint8Array> {
	const encoder = createBrotliCompress({
		params: {
			[constants.BROTLI_PARAM_QUALITY]: quality,
			[constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
		},
	});
	const input = Readable.from(source);
	input.on("error", (error) => encoder.destroy(error));
	input.pipe(encoder);
	try {
		for await (const chunk of encoder) {
			yield Uint8Array.from(chunk as Uint8Array);
		}
	} finally {
		input.destroy();
		encoder.destroy();
	}
}

export interface BrotliBoundedResult {
	readonly bytes: Uint8Array;
	readonly compressedBytes: number;
}

/** Decodes a whole Brotli stream with the container's byte caps. */
export async function collectBrotliBounded(
	source: ByteSource,
	maxCompressedBytes: number,
	maxDecompressedBytes: number,
): Promise<BrotliBoundedResult> {
	if (!Number.isSafeInteger(maxCompressedBytes) || maxCompressedBytes < 1) {
		throw new CryptoContainerError("invalid-policy-definition", "maxCompressedBytes must be a positive safe integer");
	}
	if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes < 0) {
		throw new CryptoContainerError("invalid-policy-definition", "maxDecompressedBytes must be a non-negative safe integer");
	}
	let compressedBytes = 0;
	const counted = (async function* () {
		for await (const chunk of source) {
			if (!(chunk instanceof Uint8Array)) {
				throw new CryptoContainerError("brotli-error", "compressed source yielded a non-byte chunk");
			}
			if (chunk.length === 0) continue;
			compressedBytes += chunk.length;
			if (compressedBytes > maxCompressedBytes) {
				throw new CryptoContainerError("compressed-limit-exceeded", "compressed Brotli input exceeds the policy limit");
			}
			yield Buffer.from(chunk); // copy: the producer may zero the borrowed chunk
		}
	})();

	const decoder = createBrotliDecompress();
	const input = Readable.from(counted);
	input.on("error", (error) => decoder.destroy(error));
	input.pipe(decoder);
	const output: Uint8Array[] = [];
	let decompressedBytes = 0;
	try {
		for await (const chunk of decoder) {
			const piece = chunk as Uint8Array;
			decompressedBytes += piece.length;
			if (decompressedBytes > maxDecompressedBytes) {
				throw new CryptoContainerError("decompressed-limit-exceeded", "decompressed payload exceeds the policy limit");
			}
			output.push(piece);
		}
		if (compressedBytes === 0) {
			throw new CryptoContainerError("brotli-error", "compressed payload is empty");
		}
		if (decoder.bytesWritten !== compressedBytes) {
			throw new CryptoContainerError("trailing-data", "compressed payload has bytes after the end of the Brotli stream");
		}
		const bytes = concatChunks(output);
		bestEffortZeroAll(output);
		return { bytes, compressedBytes };
	} catch (error) {
		bestEffortZeroAll(output);
		if (error instanceof CryptoContainerError) throw error;
		throw new CryptoContainerError("brotli-error", "compressed payload is not a complete Brotli stream", { cause: error });
	} finally {
		input.destroy();
		decoder.destroy();
	}
}
