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
| `dingtalk` | Set `clientId` and `clientSecret` when one or more principals use DingTalk. Use an enterprise bot in Stream mode. |
| `persona` | Optional server-side character and response style. |
| `tavilyKey` | Optional key for `/搜索 query`. Only the explicit query goes to Tavily. |
| `notes` | Optional array of `{ "principal": "owner", "title": "…", "content": "…" }` records for `/知识 query`. The owner filter applies before substring matching. |
| `stageDir` | Absolute path to the optional Stage build. Build it with base `/airi/`. |
| `port` | Defaults to `18765`, on local loopback only. |

The web page stores its access key in memory until it is locked or closed. `/记住 text`, `/记忆` and `/忘记 id` change the long-term memory list, not the chat archive. Search and notes use the retrieved material for the current answer. They do not update memories. Knowledge lookup is a small text collection, not a document importer.

## Build and run

Use the [verification workflow](../../.github/workflows/verify-personal-assistant.yml) to build Stage at `/airi/` and the assistant. It installs the locked workspace and runs the full test suite. It also checks the Stage entry script and the assistant through Caddy and Chromium. It saves the build files in GitHub Actions without pushing an image or deploying them.

For the assistant alone, install the service runtime dependencies and take `dist/` and `web/` from the verified build. Keep `web/` next to `dist/`. Set `AIRI_ASSISTANT_CONFIG` to the private config file, then start `node services/personal-assistant/dist/main.mjs`. Without `stageDir`, `/airi/` redirects to the text assistant. With `stageDir`, open the shared assistant at `/airi/assistant/`. The unmodified Stage chat is separate. Serve a dedicated, read-only Stage build without symlinks. Stage cloud login is not part of the shared assistant. The current AIRI Auth server checks for `/auth/callback`. A Stage login at `/airi/` needs an issuer that accepts the prefixed callback and a live sign-in test.

With an existing assistant build, run `node services/personal-assistant/test/relay-smoke.mjs` to check the relay. The smoke test needs Caddy and uses loopback ports `18769` and `19077`. Set `AIRI_SMOKE_STAGE_DIR` to the absolute path to a Stage build to check its entry script. Set `AIRI_SMOKE_CHROMIUM` to a Chromium executable to also check the assistant in a browser. A local fixture supplies the model response. `pnpm -F @proj-airi/personal-assistant run test:smoke` checks prefixes, port ownership, gateway POST, status codes, redirects, and cleanup. This command uses existing build files. Set `AIRI_SMOKE_CHROMIUM` to enable its browser redirect, interruption, and worker checks. Ordinary unit tests do not need Caddy or build files.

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
