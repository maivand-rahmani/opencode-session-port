# SessionPort 0.2.0 — release notes (2026-12-20)

**Status: PUBLISHED on 2026-12-20.** The protected Release workflow published
`opencode-session-port@0.2.0` to npm from tag `v0.2.0` (commit `d2a07a5`), and
it became the npm `latest`. 0.2.1 replaces it; see
[local-release-0.2.1.md](local-release-0.2.1.md).

## Why 0.2.0 and not 0.1.10

Checkpoints written by 0.2.0 use format v2 (Brotli compression and the delta
store), which 0.1.9 cannot open. 0.2.0 still opens every 0.1.x checkpoint. The
host peers also move to OpenCode 2.6.6. Both are breaking for a 0.x package, so
the minor version moves.

## What 0.2.0 contains

Merged in pull request #1 (`2172ff5`):

- **OpenCode 2.6.6.** Peers `@opencode/theme` 2.6.6 and `@opentui/*` 0.9.18;
  restore prefers `client.experimental.session.import` and falls back to the
  legacy import on older hosts.
- **Format v2 delta checkpoints.** `/checkpoint` writes an encrypted manifest
  plus encrypted, reused chunks in `.sessionport/store/`. On the synthetic
  fixture, a checkpoint one day after the first writes 1.9 MiB instead of
  35.7 MiB. `/checkpoint --self-contained` (or an explicit path) writes one
  portable file. Store cleanup previews and confirms before deleting, and a
  store lock keeps it from running during a checkpoint.
- **Reliable writes.** Temporary file, fsync, read-back check, and a
  no-overwrite publish; size and free disk are checked before the password
  prompt.
- **Higher limits.** 1 GiB payload and 100,000 messages (was 512 MiB and
  50,000); 1,000 synthetic sessions checkpoint to 281 MiB.
- **Compact checkpoints (opt-in).** `/checkpoint --compact` and
  `/checkpoint-compact` leave out the model's reasoning text; the restore
  preview warns before confirm.
- **UI.** Invalid counts ask again; reports give sizes in KiB/MiB.

Evidence: `docs/evidence/storage-matrix-20261220.md` and
`docs/evidence/storage-matrix-20261220-validation.md`.

## Not verified before release

- A running OpenCode 2.6.6 host (checked against the published 2.6.6 types).
- The owner's real database and checkpoints (all measurements synthetic).
- Linux and macOS CI jobs are non-blocking and red only on pre-existing
  failures in the Windows credential-vault probe harness and the paused cloud
  code; the required Windows job passes.

## Release path (unchanged workflow)

1. This version bump merges to `main`, and the `ci.yml` push run on that commit
   succeeds (it uploads the `package-verify-evidence` tarball).
2. Tag `v0.2.0` on that commit.
3. Owner: set the repository variables `SESSIONPORT_RELEASE_ENABLED=true` and
   `SESSIONPORT_RELEASE_VERSION=0.2.0`, run the **Release** workflow from
   `main` with tag `v0.2.0`, and approve the `npm-release` environment.
4. The workflow publishes exactly the CI-verified tarball to npm via OIDC.
