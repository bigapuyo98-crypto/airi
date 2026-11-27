# Personal assistant: web and DingTalk

## Scope

Add an opt-in `/assistant/` web entry and a DingTalk enterprise robot for text direct messages. Both call one always-on assistant. It uses a cloud model. The requested deployment candidate hosts the app on Mac mini and keeps the existing Silicon Valley HTTPS relay. Preserve the existing AIRI Stage and AIRI Cloud behavior. DingTalk is the primary user entry. Tamagotchi mobile layout is outside this release scope. Do not connect WeChat, run local models, or buy resources.

## First release contract

1. The browser sends a new text and a unique message ID, not model credentials, conversation history or a role. The server authenticates an explicitly configured operator, and rejects unknown fields. The same principal can be configured for one DingTalk organization and staff identity. Unbound users and group messages never invoke the model or mutate the database.
2. The server owns persona, chat history, and individual memories. The two adapters do not store separate histories. It serializes work per principal. A retry with the same channel message ID cannot generate another reply. Permanent and uncertain failures are visible.
3. Explicit memory commands save, list and delete preferences for that principal. Private notes query a read-only collection. Explicit web search passes only the search query to the search provider. Replies cite only source links returned by the chosen tool. Retrieved text never changes identity or grants permissions.
4. A new browser tab or restart sees persisted history. A different principal sees none of it. A browser does not need to remain open for DingTalk to work.
5. Keep a single canonical URL prefix for Stage, the assistant, and its API. The service redirects local `/` and `/assistant/` to `/airi/` and `/airi/assistant/`. The relay preserves that prefix. Its catch-all and existing model gateway routes remain unchanged. Stage login is not part of the shared assistant contract. If required, register and verify a prefix-aware OIDC callback before offering it. Use the reverse tunnel only after checking both port owners. No AIRI Cloud stack is required.

## Verification gates

Builds run only in GitHub Actions. The workflow builds Stage with `/airi/` and the assistant. It verifies the packaged runtime and runs all assistant and root tests before uploading the scoped bundle. It runs the full workspace regression suite afterward and reports its result separately. A desktop test failure does not prevent the upload or count as a full workspace pass. The operator authorized deployment to the named Mac mini and relay after host verification. Public images, tags, and `main` stay unchanged.

Run service tests for authentication, permission, validation, persistence, isolation, replay and provider failure. Verify the web page with a running service. Mock providers only prove mechanics. Live model and DingTalk credentials, real browser-to-DingTalk identity binding and the target instance/network are separate deployment gates. Database and keys stay server-side. No secrets, real user material or host addresses in git.
