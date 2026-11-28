# AIRI personal assistant

A private text assistant under `/airi/assistant/`. The web app and the DingTalk direct-message adapter share one history and one memory store. The service calls a configured OpenAI-compatible Chat Completions API over HTTPS. It does not use AIRI Cloud or run an inference server.

## Configuration

Use Node 24.22.1 or later in the Node 24 line. Put the JSON config and SQLite file outside the git and static-site directories. Restrict their access to the service account. Generate a different 32-character-or-longer random access key for each principal. Keep the model key and the DingTalk secret on the server.

| Field | Value |
|---|---|
| `dbPath` | Absolute path to a writable SQLite file. One process must own the database. |
| `model` | Object with `baseUrl`, `key` and `model`. Point `baseUrl` to the actual Chat Completions API base, not the AIRI web URL. |
| `principals` | Array of `{ "id": "owner", "key": "<random access key>" }` records. The `id` owns history and memories. Do not reuse an ID for a different person. |
| `principals[].dingtalk` | Optional `{ "corpId": "<senderCorpId>", "staffId": "<senderStaffId>" }` for a direct-message identity. |
| `principals[].contextExclusions` | Optional array of up to 50 entries, such as `[{ "channel": "web", "id": "fixture-turn-17" }]`. The `channel` is `web` or `dingtalk`. |
| `dingtalk` | Set `clientId` and `clientSecret` when one or more principals use DingTalk. Use an enterprise bot in Stream mode. |
| `persona` | Optional server-side character and response style. |
| `tavilyKey` | Optional Tavily key. Enables `/搜索 query`. Also required when `knowledge` is set. |
| `knowledge` | Optional `{ "trustedHosts": ["example.com"] }`. Enables automatic knowledge lookup and search. Use exact lowercase source hostnames, up to 50. |
| `notes` | Optional array of `{ "principal": "owner", "title": "…", "content": "…" }` records. Chat recalls relevant notes from the signed-in principal. `/知识 query` searches that principal's notes for the exact query. |
| `stageDir` | Absolute path to the optional Stage build. Build it with base `/airi/`. |
| `stickerDir` | Absolute path to an optional read-only sticker pack. It must be separate from `stageDir`. Keep the config and database outside both directories. |
| `publicOrigin` | Optional HTTPS origin, such as `https://example.com`, with no path, query, fragment, or credentials. DingTalk uses it if media upload fails. |
| `port` | Defaults to `18765`, on local loopback only. |

For each exclusion, use the channel and exact ID from `GET /airi/assistant/api/turns`. The ID must contain 1 to 200 UTF-16 code units.

The service skips matching questions and replies for that principal before it selects the latest 12 turns for ordinary model history. The archive and the history endpoint do not apply these exclusions. An empty or absent list leaves model history unchanged.

A sticker pack has a `catalog.json` array and a GIF named `<id>.gif` for each entry. Each entry has an `id` and `label`. IDs contain 1 to 32 ASCII letters, digits, underscores, or hyphens. GIFs must contain data and cannot exceed 2 MiB each. The service rejects symbolic links in the pack. Registered GIFs are public so that DingTalk can fetch them. Do not put private images in the pack.

`category` and `meaning` are optional strings. The service trims both fields before it checks their lengths.

- `category`: Up to 24 characters. The model prompt lists stickers by category. Entries with no category or a blank category share one list.
- `meaning`: Up to 80 characters. The prompt adds it in parentheses after the label if it is not blank and differs from the label.

The prompt asks the model to match the sticker to the emotion at the end of the reply. For factual or serious replies, the default is no sticker.

The web page stores its access key in memory until it is locked or closed. `/记住 text`, `/记忆` and `/忘记 id` change the long-term memory list, not the chat archive. Configured notes and collected web knowledge remain separate from personal memories.

## Automatic knowledge and search

Set `knowledge` and `tavilyKey` together to enable this flow for both web and DingTalk questions. Each principal owns its collected knowledge. Choose source hostnames for the topics that the assistant serves. An empty list disables external discovery and page extraction.

For providers that support `thinking.type`, set `knowledge.thinking` to `disabled` or `enabled`. This setting applies only to knowledge decisions and evidence review. DeepSeek reasoning shares the output token budget with JSON. Use `disabled` when reasoning exhausts that budget. Omit the setting for providers without this API field. Ordinary replies keep their existing model configuration.

For factual questions, the assistant recalls matching notes and accepted knowledge, then checks whether they answer the question. Missing, expired, or conflicting evidence triggers a public search. Small talk and personal questions use the existing conversation flow. `/搜索 query` forces a search. `/知识 query` continues to search configured notes.

Search queries use the current question. Private notes, persona, memories, and chat history are excluded from the query-generation context. Private notes can help answer locally. Their content does not enter the web evidence review. User-provided private details in a question still require the model to select a minimal public query.

Each question permits two searches, five metadata results per search, and three page extractions in total. Search requests restrict discovery to the configured hosts. Returned URLs must match an exact configured hostname before extraction, including when the provider returns subdomains. The second search has only the remaining extraction budget. Each page contributes at most 16,000 characters to review. Search metadata alone cannot qualify as evidence.

The model assesses relevance, direct support, source authority, event date, reuse value, and conflicts. The program checks source IDs, content hashes, exact evidence quotes, host eligibility, and dates. It ranks usable evidence by relevance, authority, publication time, then provider position. Provider scores remain relevance metadata and do not establish truth.

| Decision | Requirement and use |
|---|---|
| `accepted` | Direct evidence from a configured host, assessed as a primary source for the claim, with reuse value and no unresolved conflict. Available for later questions. |
| `candidate` | Evidence needs further verification. Supported secondary reports from configured hosts can inform the current answer with attribution. They do not enter later recall. |
| `rejected` | Missing direct evidence, unsuitable dates, or unresolved conflicts. Excluded from answers and recall. |

Stable facts have no automatic expiry. Changing facts expire after 24 hours. News expires at the next midnight in `Asia/Shanghai`. Today queries require both the event and publication dates to match that calendar day. Recent queries require publication within seven days. Fetch time does not replace event or publication time.

Expired evidence requires a new fetch before another observation can extend its validity. Replays and mirrored content within the validity period share one snapshot. Conflicts append separate events and block every observation of the same evidence version. A new fetch alone cannot clear a conflict.

`GET /airi/assistant/api/knowledge` uses the normal bearer authentication. It returns the caller's decisions, evidence quotes, dates, policy/model versions, assessment dimensions, and conflict reasons. The SQLite backup includes `knowledge_snapshots` and `knowledge_conflicts` alongside the chat tables. Snapshots retain the reviewed document and model assessment for audit.

The runtime logs a random resolution ID, state transitions, remaining budgets, duration, and a sanitized failure category. It does not log questions, queries, source text, or credentials. Search and model failures remain failed or unknown turns. Unverified material does not become a fabricated answer.

The DingTalk adapter reports actual search, evidence review, and answer preparation through a callback owned by each fresh turn. Review notices require at least one nonblank page body. Answer preparation requires usable sources, including recalled knowledge. Ordinary small talk has no research stages. Callbacks carry only stage names, without queries, page text, or model reasoning.

Progress notices start after eight seconds and stay at least eight seconds apart. The adapter sends only the latest stage, attempts each stage once, and allows at most three notices per turn. A slow turn without stages receives one conversational waiting notice, which counts toward that limit.

Each notice has a two-second deadline. When the result is ready, the adapter cancels pending notices. It ends their bounded wait before the final reply starts. Notice failures and unknown deliveries are not retried and do not change final delivery state. Notices stay out of chat history, and duplicate or unbound messages do not trigger them.

## Build and run

Use the [verification workflow](../../.github/workflows/verify-personal-assistant.yml) to build Stage at `/airi/` and the assistant. It verifies the packaged app through Caddy and Chromium. After the root and assistant tests pass, it uploads a runtime archive and its SHA-256 checksum. Whole-workspace regressions still run after the upload. A failed workspace check is not a release verdict.

Extract the verified archive on the app host. It contains `assistant/` with the Node dependencies and `stage/` with the optional web build. Set `AIRI_ASSISTANT_CONFIG` to the private config file, then run `node assistant/dist/main.mjs`. Without `stageDir`, `/airi/` redirects to the text assistant. With `stageDir`, open the shared assistant at `/airi/assistant/`. The unmodified Stage chat is separate. Serve a dedicated, read-only Stage build without symlinks. Stage cloud login is not part of the shared assistant. The current AIRI Auth server checks for `/auth/callback`. A Stage login at `/airi/` needs an issuer that accepts the prefixed callback and a live sign-in test.

With an existing assistant build, run `node services/personal-assistant/test/relay-smoke.mjs` to check the relay. The smoke test needs Caddy and uses loopback ports `18769` and `19077`. It checks the registered GIF and checks that an unregistered URL returns `404`. Set `AIRI_SMOKE_STAGE_DIR` to the absolute path to a Stage build to check its entry script. Set `AIRI_SMOKE_CHROMIUM` to a Chromium executable to also check the assistant reply and sticker image in a browser. A local fixture supplies the model response. `pnpm -F @proj-airi/personal-assistant run test:smoke` checks prefixes, port ownership, gateway POST, status codes, redirects, and cleanup. This command uses existing build files. Set `AIRI_SMOKE_CHROMIUM` to enable its browser redirect, interruption, and worker checks. Ordinary unit tests do not need Caddy or build files.

## Mac mini and relay

1. On the app host, check that `127.0.0.1:18765` is free. Run the service under a local supervisor so it restarts after a failure.
2. On the relay, check that `127.0.0.1:18769` is free. Use verified host keys and a dedicated SSH identity. Run the forward under a supervisor on the app host:

   ```sh
   ssh -NT -o BatchMode=yes -o StrictHostKeyChecking=yes \
     -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
     -R 127.0.0.1:18769:127.0.0.1:18765 relay-alias
   ```

3. Save the current Caddy config. Insert [`deploy/relay.caddy`](deploy/relay.caddy) before the existing catch-all in the site's `route` block. Keep the `/airi` prefix. Leave the existing gateway routes in place. Validate before reload. To roll back, restore the saved config and reload, then stop the new tunnel. Do not publish the relay port in the firewall.
4. After deployment, check the assistant page, its assets, and an authorized web reply. Check that the previous gateway route still returns its expected content type and status. Bind a real DingTalk identity and check that its reply appears in web history after reload. Check that closing the browser does not stop the bot. Check tunnel recovery after a controlled disconnect.

Only one app instance can own this SQLite file. After an interrupted turn or DingTalk delivery, the UI shows an unknown result and the service does not replay it automatically. To back up SQLite, use a consistent SQLite backup or stop the service first. Before public use, verify that the app is the only code allowed to serve the configured web origin or choose a separate origin for the private assistant.
