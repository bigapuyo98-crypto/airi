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

The earlier local frozen Stage install failed. `--offline` first reported the CJK font. A full transfer from one mirror timed out, and another mirror transferred the same file in 16.9 seconds. The second mirror cached three packages. The install stopped at 1288 of 1294 package entries with a 65-second timeout. The lockfile and global registry did not change.

A read-only check joined the 48 selected workspaces to the lockfile and pnpm store. The current macOS cache lacks these locked tarballs:

| Package | Version | Mirror size (bytes) |
| --- | --- | ---: |
| `@duckdb/duckdb-wasm` | `1.29.1-dev68.0` | 28855040 |
| `@fontsource/m-plus-rounded-1c` | `5.3.0` | 39572095 |
| `onnxruntime-node` | `1.27.0` | 100893124 |
| `onnxruntime-web` | `1.27.0` | 31145737 |

Stage has no local dependency links or build artifact. Do not repeat the local install or build. The user requires GitHub Actions for all builds. [The verification workflow](../../../.github/workflows/verify-personal-assistant.yml) now installs the locked workspace with Node 24, builds Stage at `/airi/`, runs lint and the full test suite, then saves build files and browser captures. It does not deploy or push an image. See the run evidence below.

The ordinary service suite passed 16/16 with no built app in the unit fixture. The separate smoke suite passed 13/13 locally with Chromium. Type checking, scoped lint, actionlint, and the root script suite (121/121) passed. Smoke uses a generated Stage fixture and the previous assistant build, not a new local build.

Independent review found false-positive smoke paths. The final checks cover route ownership, POST, redirect rejection, HTTP status, the Stage worker and its caught render errors, and the unique delayed answer. Before the fixes, a 503 HTML response and a 302 to a working assistant page passed, while a browser-start SIGINT exited 130. The corrected smoke rejects the 503 and the redirect in both HTTP and Chromium, and cleans temporary files and both ports on SIGINT and SIGTERM. Negative tests use only isolated fixtures. A prior Stage worker fixture run timed out; the final pass establishes successful execution, not stability.

CRAP remains above 10: runtime 132.0 and smoke script 306.0. The unit coverage input excludes browser and subprocess runs. The acceptance verdict remains BLOCKED pending remote build and tests and the remaining quality gates.

The private path test now covers a database symlink to an unborn file. The old path check passed that input because `existsSync` checks the target. The startup check now rejects the symlink before SQLite opens. The assertion failed before the fix and passed after it. The 16 service tests, type check, assistant build, and local Caddy and Chromium smoke passed. The two selected database path mutants did not survive.

## GitHub Actions evidence

- [Run 45971152221](https://github.com/bigapuyo98-crypto/airi/actions/runs/45971152221) on `e121a4a9c1aea4f28edae68ef8402f51f6c862c2`: failure. Locked install, workspace lint, the Stage `/airi/` build, the assistant build, and all 12 Linux fixture cases passed. The real Stage check timed out waiting for its service worker to control the page. The full workspace test step and build upload were skipped. [Failure screenshot](https://github.com/bigapuyo98-crypto/airi/actions/runs/45971152221/artifacts/15185591681).
- Playwright checks truthiness before awaiting the async predicate. The old smoke reloaded before worker activation. A fixture with a delayed, non-claiming worker failed before the fix. `d2c456af31297d237b6306f83f8c092123def33a` checks the resolved worker state before reloading. The smoke still requires the worker to control the page.
- [Run 45973082567](https://github.com/bigapuyo98-crypto/airi/actions/runs/45973082567) on `d2c456af31297d237b6306f83f8c092123def33a`: the real Stage and assistant builds, browser smoke, and 13/13 Linux smoke regressions passed. [Browser captures](https://github.com/bigapuyo98-crypto/airi/actions/runs/45973082567/artifacts/15185484592). The full workspace step failed. `server/apps/api/src/services/domain/billing/tests/flux-usage-migration.test.ts:7` exceeded its 5-second test timeout. Turbo reports 69/73 tasks and skipped the build upload.
- `ci.yml` runs the API in two isolated shards. The follow-up uses both shards and all non-API workspaces on the same runner. A Turbo dry run finds the same 43 test tasks before and after this split. No billing code or test timeouts changed.
- [Run 45974961748](https://github.com/bigapuyo98-crypto/airi/actions/runs/45974961748) on `0c1e70f4ec010ff0dd5c88978d72976b9fa86f44`: failure. Both builds and real browser smoke passed. The root suite passed 121/121. Both API shards passed, including the billing migration in 3.354 seconds. The remaining workspace run passed 77/78 Turbo tasks.
- Tamagotchi failed one of 1,287 tests. It passed 1,283 and skipped three. `InteractiveArea.browser.test.ts` expected the mobile input to stay at 238 px when the send action appeared. It measured 250.0625 px. Neither Tamagotchi nor server source changed in this task. Reproduce on the base commit in the existing isolated CI lane before changing layout or assertions.
- [Browser captures](https://github.com/bigapuyo98-crypto/airi/actions/runs/45974961748/artifacts/15187895570) contain `stage.png` and `assistant.png`. Both PNGs were checked after download. The verified build artifact upload was skipped because the full suite failed. The non-release branch is pushed. No production or release action ran.

## DingTalk-first deployment

The operator set Tamagotchi mobile layout outside the delivery scope. The full workspace tests still run and report failure. The assistant bundle upload requires its unit tests, the root suite, and the actual packaged HTTP and browser smoke to pass. No tests were skipped to create the bundle.

The operator authorized deployment to the named Mac mini and live tests of the model, DingTalk, and the public relay. The Reader deployment connector passed strict SSH host checks on both hosts. Reader owns the original app port, and a separate Mac mini port is available. The new relay loopback port is free. The Caddy backend runs in Docker, so it needs a private bridge route to that loopback port. Do not disturb Reader's existing path.

The Mac mini made one real Chat Completions call through the configured gateway. It returned HTTP 200 and a completion in 2.837 seconds. The reference DingTalk app obtained an OAuth token. This does not prove exclusive ownership, a Stream connection, or delivery. The ARM64 Node 24.22.1 archive passed SHA-256 verification and in-memory SQLite on the Mac mini. Only the AIRI runtime directory changed during those preflights.

[Run 45979418873](https://github.com/bigapuyo98-crypto/airi/actions/runs/45979418873) compiled both apps but did not save a bundle. Legacy pnpm deploy touched the workspace. The next test command tried to reinstall from it and failed in postinstall with `tsx` missing. [Run 45985024635](https://github.com/bigapuyo98-crypto/airi/actions/runs/45985024635) on `af84892685a5eb54ed0c8e6fb3dfe22e0e944774` succeeded. It passed 16/16 assistant unit tests, 13/13 smoke cases, 121/121 root tests, and the full workspace suite. The [runtime bundle](https://github.com/bigapuyo98-crypto/airi/actions/runs/45985024635/artifacts/15191192855) and [captures](https://github.com/bigapuyo98-crypto/airi/actions/runs/45985024635/artifacts/15190429983) are attached. The Mac mini verified archive SHA-256 `24810e4adc7403a00540ffe7ecad6fa3caf08009fb17114ef258fd238f501bea` and imported all five production dependencies.

## Live web deployment

- The Mac mini assistant listens on loopback port `18766`. LaunchAgents `net.xfe.airi.assistant` and `net.xfe.airi.relay` run in the logged-in user session. The runtime and database are separate from Reader. The access key remains in the Mac mini private config.
- The relay uses a new restricted account and loopback port `18769`. Shells, local forwarding, and other remote ports failed. The Docker-only bridge uses `airi-assistant-mini-relay.socket` on port `18770`. The bridge and tunnel add no public ports.
- Caddy proxies `/airi/` and the assistant over the existing HTTPS listener. The root, `/v1/models`, `/airi/v1/models`, and `/reader/health/ready` matched their baselines. The first Caddy attempt rolled back when the old home page changed its nonce. Repeated probes found that nonce as the only unstable field. The second attempt ignored only that field and passed. Backups: `/var/backups/airi-public-t9x7jje0/Caddyfile.before` and `/var/backups/airi-ssh-1a26hgom`.
- Public HTML and prefixed JavaScript returned 200. The anonymous assistant API returned 401. A public authorized turn returned 200 with a real model reply in 4.050 seconds. The same SQLite history survived separate app and tunnel restarts. The existing gateway and Reader still returned 401 JSON and 200 JSON respectively.
- Unattended cold boot remains untested.

## Independent DingTalk application

- DWS `v1.0.66` confirmed the selected organization and no existing `AIRI` app. `devapp +create` without a description returned `67010` (exit 1); list readback still returned zero matches. After checking [DWS issue #1517](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/issues/1517), adding the short description `个人问答助手` and keeping the name and profile unchanged succeeded (exit 0). This does not establish a general meaning for `67010`.
- `devapp +get` confirmed the new app. `devapp +robot-get` returned `configured=true`, `mode=STREAM`, and `robotStatus=ONLINE`; this is the platform configuration, not a live Mac mini connection. The existing reference app was not changed.
- The server-side `dev app scope set --precheck-only --publish=false` returned `outcome=planned` for one user. After release authorization, `dev app scope get` already matched that plan. No additional scope write was needed.
- `dev app version create` created version `1.0.0`. The approval precheck returned `requiresApproval=false`, `sensitive=false`, and `publishable=true`. The version snapshot contained only the bot ability and no sensitive scopes. `dev app version publish` and the status readback both returned `RELEASE` (exit 0). Scope readback still returned `allVisible=false`, one user, and no departments, roles, or groups.
- The new credentials passed a real OAuth request from the Mac mini (HTTP 200). A captured subprocess sent them through SSH standard input. The existing private config was backed up, then updated atomically with mode `0600`. All existing fields remained equal. The original principal gained the operator binding. Credentials were not printed by these scripts.
- `launchctl kill SIGTERM` restarted the assistant through its existing KeepAlive policy. The new process logged `connect success` and the assistant listening message in 1.620 seconds. It retained all three baseline turns. `lsof` found two established connections. The new log segment did not contain the known application secret, model key, or web access key.
- Public postflight passed 9/9 checks (exit 0): gateway home, gateway API, legacy prefixed gateway path, Reader readiness, Stage HTML and module, assistant page, anonymous rejection, and authorized history. An initial check incorrectly expected `401 JSON` for the legacy prefixed path. The active Caddy file matched the saved deployment candidate and excluded that path from AIRI. Its preserved response is `200 HTML`. The check was corrected, not the route.
- The operator sent the requested real direct message. Read-only local and public history requests returned HTTP 200 (exit 0). Both returned four records with identical per-record hashes: three original web turns and one DingTalk turn.
- The DingTalk turn has `status=done`, `delivery=sent`, and a non-empty answer. It is an ordinary model reply, not a memory command. The operator binding and acceptance text matched. Real delivery passed 1/1. This sample does not establish a long-term failure rate.
- Delivery becomes `sent` only after the DingTalk response passes HTTP and `errcode=0` checks (`services/personal-assistant/src/dingtalk.ts:56-58`). The authenticated history route reads the same principal store (`services/personal-assistant/src/app.ts:185`). The web client fetches and renders that history (`services/personal-assistant/web/assistant.js:32,96`). Browser rendering of this specific new turn was not checked.
- Deployment and real direct-message tasks are complete. The full product verdict remains blocked by the existing CRAP failure. Cold boot remains untested.
