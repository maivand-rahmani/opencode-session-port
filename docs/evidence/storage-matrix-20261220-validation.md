# Validation run for the storage and 2.6.6 work (2026-12-20)

Branch `lane/opencode-2-6-6` at `97a8087` plus this document and the CI
comment fix. Linux x64 cloud container, Bun 1.3.10 (the CI pin), Node
v22.24.0 on `PATH`, npm 10.9.9 (CI pins npm 11.5.1). Not run on Windows or
macOS here, and not against a real OpenCode 2.6.6 host.

| Command | Exit | Result |
| --- | --- | --- |
| `bun install --frozen-lockfile` | 0 | lockfile unchanged |
| `bun run typecheck` | 0 | `tsc --noEmit`, no errors |
| `bun test` | 1 | 1503 pass, 10 fail, 1518 tests across 97 files (39.9 s) |
| `bun run build:tui` | 0 | `build:tui ok: dist/tui.js (1200150 bytes)` |
| `bun run verify:package` | 0 | `{"ok": true, "problems": []}` |
| `bun run verify:package --install --keep` | 0 | `{"ok": true, "problems": []}`; npm and Bun consumers install 98 files |

## The 10 test failures

All 10 also fail on `main` with Bun 1.3.10 on Linux, before any change in
this branch. None is in code this branch touched.

- `tests/cloud/state/store.test.ts`: "encrypted local state > missing
  ciphertext fails closed and is never resealed" expects the
  `missing-ciphertext` code and gets `state-corrupt`. This is in `src/cloud`,
  which is paused, so it was left alone.
- `synthetic credential vault probe guards` (9 tests): the first fails at
  `expect(decoded?.credential).toEqual(CREDENTIAL)` after
  `decodeChildPayload(encodeChildPayload(...))`; the probe harness targets
  the Windows credential vault and its stdin framing, and the others stop at
  the same decode.

On GitHub's ubuntu-24.04 runner (pull request #1, first run) the same 10
failed plus one more in paused code: `tests/cloud/auth/session-owner.test.ts`,
"session owner lock primitive > release fails closed when the nonce file
identity is replaced" (1512 pass, 11 fail). It passes in this container.

The `compiled TUI bundle > native keyring stays external` check failed once
on Linux earlier in this work and passed in this run. It is listed so a
repeat failure is recognized.

## What this run does not cover

- A real OpenCode 2.6.6 host: no runnable 2.6.6 host was available. The 2.6.6
  surfaces were checked from the published `@opencode/plugin` 2.6.6 types.
- The owner's live database and real checkpoints (not reachable from here,
  and never touched).
- macOS and Windows: the new `verify-unix` CI job covers macOS once it runs on
  GitHub.
- zstd on the host runtime: not used by the product, measured only as a
  comparison point.
