# SessionPort 0.2.1 — release notes (2026-12-20)

**Status: PREPARED, not published.** `opencode-session-port@0.2.0` stays the npm
`latest` until the owner approves this release and the protected Release
workflow publishes it.

## What 0.2.1 fixes

Merged in pull request #4:

- **Project check on OpenCode 2.6.6.** `/checkpoint` and `/restore` stopped with
  "The active project could not be verified with the host; no artifact was
  written." when OpenCode was opened in a subfolder of a Git repository or in a
  folder reached through a symlink. OpenCode reports the repository root, with
  symlinks resolved, as the project directory. SessionPort now accepts a
  project directory that is the active folder or one of its ancestors, checked
  as given and after resolving symlinks. The echoed folder must still match
  exactly, and a sibling, a folder below the active one, or a relative path is
  still refused.

Checkpoint format, limits and options are unchanged from 0.2.0.

## Not verified before release

- A running OpenCode 2.6.6 host. The fix follows how `@opencode/core` 2.6.6
  resolves a project and is tested with fake host answers of that shape.
- The owner's real database and checkpoints.

## Release path (unchanged workflow)

1. This version bump merges to `main`, and the `ci.yml` push run on that commit
   succeeds (it uploads the `package-verify-evidence` tarball).
2. Tag `v0.2.1` on that commit.
3. Owner: set the repository variable `SESSIONPORT_RELEASE_VERSION=0.2.1`
   (`SESSIONPORT_RELEASE_ENABLED` stays `true`), run the **Release** workflow
   from `main` with tag `v0.2.1`, and approve the `npm-release` environment.
4. The workflow publishes exactly the CI-verified tarball to npm via OIDC.
