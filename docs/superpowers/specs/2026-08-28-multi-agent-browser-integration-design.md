# Multi-Agent Browser Integration Design

## Status

Approved for Milestone 1 implementation, with promotion conditional on a real-browser identity preflight proving that the normalized public MCP `x-request-id` equals ChatGPT web's `metadata.request_id` for the same turn.

## Goal

Add a local multi-agent orchestration subsystem to GitHub Editor v3. One prime ChatGPT conversation may spawn at most two concurrent worker ChatGPT conversations, route follow-up messages back to the exact worker conversations, and receive worker results through `agents.status`.

## Architecture

The existing public MCP gateway remains the only Internet-facing control plane. The public server captures and normalizes the current request's `x-request-id`, exposes one model-facing `agents` tool, and forwards the action plus immutable request context through the existing `LocalAgentGateway` RPC.

The persistent Mac local agent owns an `AgentBroker`, exact request-correlation registry, durable broker store, and loopback-only `BrowserBridge`. A Chrome extension observes only allowlisted ChatGPT web identity evidence, posts exact `requestId -> conversationId` correlations to the bridge, redeems narrowly typed browser commands, submits text through the ChatGPT composer, and durably retries terminal command ACKs.

The model never supplies caller `conversationId` or an authority-bearing `workerId`. Worker destination IDs/labels are routing selectors only. Caller authority is derived exclusively from exact request-ID correlation.

## Identity

`normalizeRequestIdHeader` accepts exactly one header value, takes the portion before `/`, trims it, and permits only `[A-Za-z0-9_-]` with length 1..100. Missing, malformed, duplicate/ambiguous values resolve to `null`.

The Mac-side `CorrelationRegistry` stores exact request-ID ownership. Re-observation from the same conversation is idempotent. Evidence assigning the same request ID to a different conversation creates a sticky conflict. `awaitConversation(requestId, timeoutMs)` waits only for that exact request ID; no active-tab, timing, prompt, label, tool-name, recent-chat, or arrival-order fallback exists.

Every `agents` action first resolves the HTTP request ID to its proven conversation. Missing/timeout/conflicted evidence fails with `AGENT_IDENTITY_LOST`.

## Model-facing tool

Expose exactly one tool named `agents` with actions:

- `spawn`: prime-only. Input: optional shared `context` and 1-2 workers `{ label, task }`.
- `status`: prime-only. Returns that prime's run, workers, states, latest results, command failures, and slot usage.
- `message`: prime-only. Input: `worker` destination ID or unique label plus `message` text. A sleeping worker is reactivated in its exact bound conversation.
- `finish`: worker-only. Input: `result`. There is no caller worker ID or conversation ID field.

Milestone 1 reuses existing OAuth scopes: `status` requires `local:read`; `spawn`, `message`, and `finish` require `local:write`.

## Broker lifecycle

Milestone 1 supports one prime run at a time. A run contains `primeConversationId`, shared context, workers, and timestamps. Workers expose only these states:

- `invited`: a slot is reserved while a browser command is awaiting committed delivery.
- `active`: bootstrap or reactivation was committed to the exact worker chat.
- `sleeping`: `finish` was accepted; the result is retained, the active slot is released, and the exact chat remains addressable.
- `failed`: bootstrap/delivery failed explicitly or timed out.

At most two `invited`/`active` workers may exist at once. Slot reservation and rollback are serialized through the broker. A third spawn/reactivation is rejected before a browser command is created.

The first proven conversation that successfully calls `spawn` becomes the prime. Workers can never become prime and cannot call `spawn`, `status`, or `message`. Stranger conversations cannot inspect or control a run.

`finish` identifies the caller exclusively by its proven conversation binding, stores the latest result, and moves that worker to `sleeping`.

## Browser command model

Only two command types exist:

- `bootstrap-worker`: fresh ChatGPT chat, no target conversation yet.
- `message-worker`: exact existing worker `conversationId` target.

Commands have stable random IDs, a per-document lease owner, queued/leased phase, timestamps, and bounded text. The bridge durably persists leases before returning command text. A second browser document cannot redeem an already leased command.

Terminal ACKs produce durable receipts. Duplicate ACK replay is accepted only for the same command/document/conversation tuple and returns the previously committed outcome. The broker transition is idempotent by `browserCommandId`, so a crash between broker persistence and command-receipt persistence cannot duplicate semantic delivery.

Command timeout creates an explicit terminal failure and notifies the broker; it never leaves a worker hanging indefinitely.

## Browser bridge

The browser bridge binds only to `127.0.0.1`, trying a small configured local port range. It has a token independent of `LOCAL_AGENT_TOKEN`.

Allowed protocol:

- `GET /hello`
- `POST /pair`
- `POST /correlations`
- `POST /commands/redeem`
- `POST /commands/ack`

There is no generic RPC, navigation, click, type, JavaScript, filesystem, shell, process, terminal, or settings route.

Only `chrome-extension://` origins are accepted. Ordinary web origins including `https://chatgpt.com`, `http://localhost`, and `null` are rejected. Operational routes require a timing-safe bearer-token match. Request bodies and durable queues are bounded.

## Chrome extension

The MV3 service worker exclusively holds the bridge token. Pairing and terminal command ACK outbox are stored in `chrome.storage.local`; tab-to-conversation mappings are stored in `chrome.storage.session`. The ACK is persisted before the first network attempt and retried after service-worker/browser restart.

The MAIN-world Fiber helper exposes only allowlisted opaque identity evidence: request IDs and conversation evidence. It never exports tool arguments, results, arbitrary React props, reasoning, or transcript content.

The isolated content script:

1. tracks the concrete `/c/<conversationId>` route;
2. confirms current request IDs through the background worker and `/correlations`;
3. handles only marked `bootstrap-worker` / `message-worker` commands;
4. refuses stale or wrong-conversation markers;
5. preserves any existing user draft;
6. waits for a connected idle composer;
7. inserts and re-verifies the exact text before sending;
8. ACKs the irreversible send, including the newly assigned conversation ID for a fresh worker.

For an existing worker conversation, the service worker prefers an already-bound tab. A fallback tab may hand the command to that exact existing tab; otherwise it must itself still show the exact target conversation before redemption/submission.

## Persistence

Mac-side durable broker state contains run ownership, worker states, exact conversation bindings, results, and current browser command IDs. Browser-bridge durable state contains its pairing token, pending commands, and terminal receipts. Writes use atomic temp-file replacement and serialized write ordering.

Extension durable state contains only pairing/retry/control metadata. No transcript recorder is imported.

## Worker bootstrap

The generated bootstrap states that the conversation is a worker; includes its label, assigned task, shared context, scope/boundaries; instructs it not to spawn workers; tells it to use GitHub Editor v3 tools normally; and tells it to call `agents({ action: "finish", result: "..." })` when done. Any displayed worker ID is descriptive only and has no authorization meaning.

## Compatibility and licensing

Existing GitHub, Gmail, local filesystem, shell, terminal, visual, process, OAuth, and MCP semantics remain unchanged except for the additive `agents` tool and Mac-local browser subsystem.

Adapt only the minimum browser/correlation/durability concepts from Chat On Steroids 2.0.2. Preserve the MIT copyright/permission notice for substantially adapted browser logic in `THIRD_PARTY_NOTICES.md` and source comments where appropriate.

## Verification and promotion gates

Automated tests must cover request normalization; missing/conflicting/late correlations; one/two-worker spawn; third-slot rejection; worker/stranger authorization rejection; finish attribution without worker ID; sleeping-worker reactivation; exact-conversation message delivery; browser origin/token rejection; absence of generic bridge routes; command lease ownership; duplicate ACK idempotency; persisted restore; timeout failure; extension ACK-outbox restart behavior; and unchanged existing tool schemas/behavior.

`npm run check` must pass.

Promotion additionally requires a manual real-ChatGPT certification: prime `spawn` -> one fresh worker bootstrap exactly once -> worker uses GitHub Editor v3 -> worker `finish` is attributed to that exact worker -> prime `status` receives the result -> prime `message` reaches the same worker chat exactly once. Repeat bootstrap with an intentional extension service-worker restart and verify no duplicate bootstrap. If the live `x-request-id` / `metadata.request_id` equality preflight fails, do not weaken identity; Milestone 1 is not promoted.
