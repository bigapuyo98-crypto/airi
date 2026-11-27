# 01: Bring up the shared personal assistant

Status: blocked

Spec: [Personal assistant](../spec.md)

Baseline: `894f7913a6d2a68c0ab4285fc2a97f119f8a6546`, clean at task start. The user authorized `dev` creation and grouped commits and push for non-release GitHub Actions verification. The feature branch has no commits outside the baseline. Keep `main`, tags, GHCR and deployment unchanged. The existing Stage client builds its chat runtime in the browser. Keep that path unchanged. Confirmed Node 24.22.1 can open built-in SQLite 3.53.4. The pinned pnpm 11.24.0 resolves through the temporary npm mirror; default registry access timed out. No project-specific model or DingTalk credentials were found in the current environment.

Deployment candidate: Mac mini app behind the existing Silicon Valley HTTPS relay. Read-only public probes found that the requested `/airi` and `/airi/` paths return the same gateway UI and main asset as `/`. An unauthenticated probe of `/airi/v1/models` returned HTML. The gateway's `/v1/models` returned HTTP 401 JSON. The host in this session is not the target Mac mini. The user confirmed that the relay candidate port is available. Use the agreed port in local verification. This is not authorization to change Caddy, start a production tunnel, or deploy. The Caddy site config and target Mac mini port owner are not verified. Keep the existing gateway in place.

## Local implementation and evidence

- The service now owns web and DingTalk turns, identity binding, SQLite history, individual memories, cloud model calls, and explicit search and notes. It does not change the original Stage chat store. The root assistant entry redirects to the canonical `/airi/assistant/` URL.
- See [acceptance-report.json](../acceptance-report.json) for gate results. The service suite passed 16/16 tests and root script tests passed 121/121. Type checking, the assistant build, scoped lint, and local Caddy plus Chromium smoke completed successfully. The relay test left a fixture `/v1/models` route intact. It used a local model protocol fixture and did not test SSH or real provider credentials.
- The independent Standards and Spec reviews identified static access to private files, timeout classification, local redirects, cloud login, and draft loss. Added canonical private path checks and rejected symlinks in the Stage artifact, recorded timeouts as unknown without replay, added the redirects, and preserved the next draft. Stage cloud login is out of scope because the existing issuer only validates the unprefixed callback. Its prefixed flow still requires a registered issuer and a live sign-in test.
- `pnpm-lock.yaml` preserves all baseline entries. Only the new workspace importer and its required dependency entries were added.

## Blockers and next step

Frozen Stage install still fails. `--offline` first reported the CJK font. A full transfer from one mirror timed out, and another mirror transferred the same file in 16.9 seconds. The second mirror cached three packages. The install stopped at 1288 of 1294 package entries with a 65-second timeout. The lockfile and global registry did not change.

A read-only check joined the 48 selected workspaces to the lockfile and pnpm store. The current macOS cache lacks these locked tarballs:

| Package | Version | Mirror size (bytes) |
| --- | --- | ---: |
| `@duckdb/duckdb-wasm` | `1.29.1-dev68.0` | 28855040 |
| `@fontsource/m-plus-rounded-1c` | `5.3.0` | 39572095 |
| `onnxruntime-node` | `1.27.0` | 100893124 |
| `onnxruntime-web` | `1.27.0` | 31145737 |

Stage has no local dependency links or build artifact. Do not repeat the local install or build. The user requires GitHub Actions for all builds. [The verification workflow](../../../.github/workflows/verify-personal-assistant.yml) now installs the locked workspace with Node 24, builds Stage at `/airi/`, runs lint and the full test suite, then saves build files and browser captures. It does not deploy or push an image. Its remote result is not yet available.

The ordinary service suite passed 16/16 with no built app in the unit fixture. The separate smoke suite passed 12/12 with Chromium. Type checking, scoped lint, actionlint, and the root script suite (121/121) passed. Smoke uses a generated Stage fixture and the previous assistant build, not a new local build.

Independent review found false-positive smoke paths. The final checks cover route ownership, POST, redirect rejection, HTTP status, the Stage worker and its caught render errors, and the unique delayed answer. Before the fixes, a 503 HTML response and a 302 to a working assistant page passed, while a browser-start SIGINT exited 130. The corrected smoke rejects the 503 and the redirect in both HTTP and Chromium, and cleans temporary files and both ports on SIGINT and SIGTERM. Negative tests use only isolated fixtures. A prior Stage worker fixture run timed out; the final pass establishes successful execution, not stability.

CRAP remains above 10: runtime 132.0 and smoke script 306.0. The unit coverage input excludes browser and subprocess runs. The acceptance verdict remains BLOCKED pending remote build and tests and the remaining quality gates.

The private path test now covers a database symlink to an unborn file. The old path check passed that input because `existsSync` checks the target. The startup check now rejects the symlink before SQLite opens. The assertion failed before the fix and passed after it. The 16 service tests, type check, assistant build, and local Caddy and Chromium smoke passed. The two selected database path mutants did not survive.

After release authorization, verify the Mac mini loopback port, existing Caddy config and authorized SSH setup. Use the already confirmed relay port without reopening its selection. Load the model and DingTalk configuration from a private file and verify real delivery, gateway preservation, and restart recovery. No commit, push, or production change occurred before the new dev authorization.
