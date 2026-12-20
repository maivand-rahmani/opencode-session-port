# Storage matrix and scale reproduction (2026-12-20)

Status: **Phase 0 measurement on a synthetic fixture.** Nothing here was
measured on the owner's live OpenCode database or real checkpoints; this
workspace cannot reach them. Every number below is a goal-setting input, not a
claim that a target is met on real data. Re-measuring on the real database
(read-only, `PRAGMA query_only = ON`) is still open.

Raw results: `docs/evidence/storage-matrix-20261220/*.json` (one file per run).
Scripts: `scripts/storage-matrix/{fixture,matrix,delta,delta-real,scale,common}.ts`.

## 1. Environment and limits

| Item | Value |
| --- | --- |
| Machine | Linux x64 cloud container, 4 vCPU, 15 GiB RAM, no swap |
| Runtimes | Bun 1.4.5 for the matrix; Bun 1.3.10 (the CI pin) for the 540-session before/after runs |
| Repository | `feat/storage-2-6-6` at `bd82eaf` (matrix and 250–2000 runs), plus the preflight commit for the 540 runs |
| Crypto | Real libsodium 0.8.4 container, experimental profile code 1 (Argon2id ops 2 / 128 MiB, 64 KiB frames, gzip-6) |
| Pipeline | Real collector with dependency closure, real streaming serializer, real container, real artifact writer and reader |
| Fakes | Host read port (fixture) and the password provider (fixed test password) |

Limits: one machine, one run per cell, no CPU pinning; three to four matrix
processes ran at once, so timings carry contention noise. Peak RSS is the
process high-water mark (`resourceUsage().maxRSS`), not the OpenCode host's.

## 2. Fixture and how it compares with the 2026-11-13 real data

Seeded generator over this repository's own code and docs (tool outputs in the
host's `read`/`grep` shapes, prose for reasoning), with token mutation at rate
0.2 as the calibration knob. Calibrated so single-stream codec ratios land
near the real ones:

| Shape (252 sessions) | Real 2026-11-13 | Fixture |
| --- | --- | --- |
| Sessions / child sessions | 252 / ~245 | 252 / 245 |
| Messages | ~22,800 | 18,930 |
| Payload | 248.4 MiB | 246.2 MiB |
| Child-session byte share | 87% | 87.1% |
| Tool / reasoning / text / other | 130.3 / 88.1 / 2.9 / ~27 MiB | 155.4 / 76.1 / 2.9 / 11.8 MiB |
| gzip-6 ratio | 2.74 | 2.56 |
| Brotli-9 vs gzip-6 | 27.6% smaller | 28.0% smaller |
| Brotli-11 vs gzip-6 | 31.4% smaller | 32.9% smaller |
| Current artifact | 90.3 MiB | 96.4 MiB |

Known gaps: the fixture has fewer messages per session (75 vs ~90), more tool
bytes and fewer "other" bytes, and tool outputs that rarely exceed 32 KiB. The
truncation rows in section 5 therefore understate what truncation would do on
real data with large file reads.

## 3. Lossless compression (252 sessions, one stream, same serialized bytes)

Artifact size = compressed bytes + the exact current envelope overhead (72
bytes + 21 bytes per 64 KiB frame). gzip-6 is the real container output.

| Codec | Artifact | vs gzip-6 | Compress | s/GiB | Decompress s/GiB |
| --- | --- | --- | --- | --- | --- |
| gzip-6 (current) | 96.4 MiB | — | 4.6 s | 19 | (real open incl. KDF: 4.2 s) |
| Brotli-5 | 81.3 MiB | 15.6% | 6.1 s | 26 | 4.0 |
| **Brotli-9** | **69.4 MiB** | **28.0%** | 46.4 s | 193 | 3.7 |
| Brotli-11 | 64.7 MiB | 32.9% | 518.9 s | 2,158 | 5.8 |
| zstd-3 | 90.0 MiB | 6.6% | 2.1 s | 9 | 2.5 |
| zstd-19 | 62.8 MiB | 34.8% | 152.6 s | 635 | 2.2 |

zstd runtime support, checked directly: Bun 1.3.10 and Bun 1.4.5 expose
`zlib.zstdCompressSync`; **Node 22.14.0 (the CI Node pin) does not**; Node
22.24.0 does. Brotli is in every runtime checked. Brotli-11 is too slow for an
interactive command (about 36 minutes per GiB on this machine).

## 4. Delta checkpoints (prototype chunk store)

`scripts/storage-matrix/delta.ts` is a measurement prototype, not a format:
per-message keyed BLAKE2b-128 identity in the manifest, chunks of consecutive
new messages keyed by BLAKE2b-256 MAC, each chunk compressed then sealed with
XChaCha20-Poly1305 under a subkey of one Argon2id derivation (0.36 s), chunks
written before the manifest. Every restore was rebuilt from the store and
compared **byte for byte** with the real serializer's output for the same
history: all 20 restores matched.

History: 60 days of fixture activity (about 4 MiB of payload per day). Day 0
is 30 days before the end. Each later checkpoint writes only new chunks plus
a new manifest.

Brotli-9, 1 MiB chunk target (best of the measured targets):

| Checkpoint | Sessions | Payload | New payload | Written by this checkpoint | A full gzip-6 artifact instead | Store total |
| --- | --- | --- | --- | --- | --- | --- |
| Day 0 (full) | 130 | 120.5 MiB | 120.4 MiB | 41.5 MiB | 47.1 MiB | 41.3 MiB |
| +1 day | 134 | 124.6 MiB | 4.1 MiB | **1.7 MiB** | 48.8 MiB | 42.8 MiB |
| +7 days | 158 | 150.1 MiB | 25.5 MiB | **9.0 MiB** | 58.7 MiB | 51.5 MiB |
| +30 days | 252 | 246.2 MiB | 96.1 MiB | **33.4 MiB** | 96.4 MiB | 84.5 MiB |

Four full gzip-6 checkpoints of this history take 251 MiB; the delta store
holding all four restorable checkpoints takes 84.5 MiB. Manifests were 0.2–0.4
MiB each at this target.

Chunk target trade-off (store after +30 days, Brotli-9; "allocated" counts 4
KiB blocks as `du` would):

| Target | Store logical | Store allocated | Files | Manifest at +30 |
| --- | --- | --- | --- | --- |
| 16 KiB | 101.1 MiB | 149.2 MiB | 17,846 | 1.02 MiB |
| 64 KiB | 96.4 MiB | 106.4 MiB | 5,051 | 0.55 MiB |
| 256 KiB | 89.8 MiB | 92.0 MiB | 1,160 | 0.42 MiB |
| **1 MiB** | **84.5 MiB** | **85.3 MiB** | **389** | **0.39 MiB** |
| 256 KiB, gzip-6 | 97.3 MiB | 99.6 MiB | 1,160 | 0.41 MiB |

Small chunks lose Brotli context and pay per-file block overhead. Delta
without Brotli (gzip-6 at 256 KiB) still makes repeat runs small but does not
make the store smaller than a full gzip artifact.

Not measured: the owner's real activity rate (deltas scale with new messages
per day); read-only SQL on `time.created` against the real database is the
way to estimate it.

## 4b. Format v2 as shipped (`aeab57f` and later, Bun 1.3.10)

`scripts/storage-matrix/delta-real.ts` drives the real product code: the real
`runCheckpointFlow` with `writeDeltaChunks`, the experimental profile (Argon2id
ops 2 / 128 MiB, Brotli-9), the real atomic artifact writer, and restore
through `createDeltaAwareCryptoFactory`. Same fixture and history as section 4.
Every restore rebuilt the exact serialized payload and passed the manifest's
SHA-256 and size check (`restoreByteExact: true` in every row).

| Checkpoint | Sessions | Payload | Written, 256 KiB chunks | Written, 1 MiB chunks | Self-contained Brotli-9 instead | Store total (256 KiB / 1 MiB) | Restore (256 KiB) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| day 0 (full) | 130 | 120.47 MiB | **44.08 MiB** (20.02 s) | 41.45 MiB (19.97 s) | 34.53 MiB (42.62 s) | 44.05 / 41.44 MiB | 3.77 s |
| +1 day | 134 | 124.53 MiB | **1.93 MiB** (9.59 s) | 2.68 MiB (8.45 s) | 35.72 MiB (42.67 s) | 45.95 / 44.1 MiB | 3.47 s |
| +7 days | 158 | 149.95 MiB | **9.55 MiB** (11.75 s) | 10.4 MiB (12.98 s) | 42.97 MiB (52.78 s) | 55.46 / 54.47 MiB | 4.82 s |
| +30 days | 252 | 246.53 MiB | **35.65 MiB** (21.7 s) | 34.58 MiB (23.88 s) | 70.51 MiB (83.12 s) | 91.04 / 89.01 MiB | 7.69 s |

After +30 days the 256 KiB store holds 1172 chunk files; the 1 MiB store holds
399. Manifests are about 0.06 MiB. Peak RSS was
4283.1 / 4469.1 MiB for the whole script, which also builds
the self-contained artifact and restores each checkpoint in the same process.

Chunk target decision: **256 KiB** (`DEFAULT_DELTA_CHUNK_TARGET_BYTES`). It
writes less on the frequent case (+1 day: 1.93 vs 2.68 MiB) for a store
about 2 MiB larger after 30 days. The manifest records each segment, so the
target can change later without a format change.

Read this table honestly: the first delta checkpoint (44.08 MiB) is
larger than one self-contained Brotli-9 artifact (34.53 MiB), because
chunks compress independently. The store wins from the second checkpoint on,
and whenever more than one checkpoint is kept. `/checkpoint --self-contained`
still writes one portable file.

## 5. Lossy compact variants (252 sessions)

| Variant | Items changed | Payload | gzip-6 artifact | Brotli-9 artifact |
| --- | --- | --- | --- | --- |
| Lossless reference | — | 246.2 MiB | 96.4 MiB | 69.4 MiB |
| No reasoning | 9,454 reasoning items (76.1 MiB) | 170.1 MiB | 54.0 MiB | 38.2 MiB |
| No reasoning + tool > 32 KiB truncated | + 105 tool items (0.3 MiB) | 169.8 MiB | 54.0 MiB | 38.2 MiB |
| No reasoning + tool > 8 KiB truncated | + 5,521 tool items (28.9 MiB) | 139.5 MiB | 44.9 MiB | 31.4 MiB |
| Tool > 8 KiB truncated only | 5,521 tool items (28.9 MiB) | 215.5 MiB | 86.9 MiB | 62.0 MiB |

Truncation keeps half the threshold from the head and half from the tail with
a marker that states the original byte count. As noted in section 2, the
fixture's tool outputs are smaller than real ones, so the 32 KiB row is not
representative.

## 6. Existing retention (reference, 252 sessions)

| Mode | Kept sessions | Payload | gzip-6 artifact | Brotli-9 artifact |
| --- | --- | --- | --- | --- |
| since-compaction | 18 of 252 | 42.5 MiB | 16.7 MiB | 12.1 MiB |
| roots (2 most recent roots) | 81 of 252 | 78.4 MiB | 30.7 MiB | 22.2 MiB |

The fixture's roots hold 13% of bytes, so since-compaction keeps more here
than the real 13.6 MiB.

## 7. Scale reproduction (product checkpoint sequence, retention "all")

Product caps: `maxSessions` 1000, `maxTotalMessages` 50,000,
`maxDecompressedBytes` 512 MiB.

| Sessions | Result with product caps | Stage | After password? | Peak RSS |
| --- | --- | --- | --- | --- |
| 250 | written, 95.5 MiB | — | — | 1.0 GiB |
| 500 | written, 190.6 MiB | — | — | 1.8 GiB |
| **540** | **failed: `decompressed-limit-exceeded`** | **seal** | **yes, 25 s after the prompt** | 2.2 GiB |
| 1000 | failed: `total-message-limit-exceeded` (50,047 messages) | collection | no | 2.4 GiB |
| 2000 | failed: `session-limit-exceeded` | retention enumeration | no | 0.2 GiB |

With caps opened (memory only), every size completed:

| Sessions | Artifact | Peak RSS | Total time |
| --- | --- | --- | --- |
| 250 | 95.5 MiB | 1.0 GiB | 23 s |
| 500 | 190.6 MiB | 1.8 GiB | 47 s |
| 1000 | 385.0 MiB | 3.3 GiB | 93 s |
| 2000 | 773.0 MiB | 6.5 GiB | 185 s |

Peak RSS grows at roughly 3.2× the payload because collection holds every
message in memory before sealing. Inside the OpenCode host that memory adds
to the host's own.

On real-shaped data (~90 messages and ~0.99 MiB per session) the 512 MiB
payload cap is reached at about 520 sessions and the 50,000-message cap at
about 550, so **the first failure a growing real workspace meets is the
after-password `decompressed-limit-exceeded`.**

### Before and after the preflight (540 sessions, Bun 1.3.10)

| | Failing stage | Asked for a password? | Time to the error | User-facing reason |
| --- | --- | --- | --- | --- |
| Before | seal | yes | 66.9 s | "…exceeds the configured size limit (decompressed-limit-exceeded)." |
| After | preflight | **no** | 43.2 s | "This project's sessions add up to 534.7 MiB (540 sessions, 41148 messages), above the 512.0 MiB checkpoint limit. Nothing was written and no password was asked for. Choose a smaller retention option and try again." |

The preflight's extra serialization pass raised this run's peak RSS from 2.2
to 2.8 GiB (garbage from one more pass before collection). Removing the
in-memory payload altogether (two-pass collection) is the open memory fix.

### Raised limits (owner-directed, 2026-12-20, Bun 1.3.10)

The owner chose to raise the experimental limits to a 1 GiB payload (artifact
cap 1088 MiB) and 100,000 total messages; `maxSessions` stays 1,000. The same
1,000-session product run with the preflight now writes a checkpoint:

| Run | Result | Payload | Messages | Artifact (Brotli-9) | Peak RSS | Total time |
| --- | --- | --- | --- | --- | --- | --- |
| New limits | written | 984.6 MiB (96% of the cap) | 75,642 | 281.2 MiB | 5.0 GiB | 331 s |
| New limits, collector hint in the measuring pass | written | 984.6 MiB | 75,642 | 281.9 MiB | **3.9 GiB** | 352 s |

The preflight's measuring pass alone raised peak RSS from 3.1 to 5.0 GiB,
because the garbage collector did not keep up with the dropped chunks. It now
asks Bun for a full collection every 128 MiB measured (feature-detected; no
effect off Bun), which cost about 13 s and brought the peak to 3.9 GiB. This
synthetic project sits at 96% of the new payload cap, so a real project of
the same shape near 1,000 sessions will still meet the clear preflight stop.
Raw: `scale-1000-all-product-1gib-preflight{,-gc}.json`.

## 8. What this measurement does not show

- Anything about the owner's real database, real activity rate, or real tool
  output size distribution.
- Any OpenCode 2.6.6 host behavior (no runnable 2.6.6 host was available).
- macOS or Windows timings.
- zstd on the OpenCode host runtime (only Bun 1.3.10/1.4.5 and Node were
  checked directly).
