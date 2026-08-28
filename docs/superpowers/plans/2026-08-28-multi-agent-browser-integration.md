# Multi-Agent Browser Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a fail-closed, Mac-local browser orchestration subsystem that lets one proven prime ChatGPT conversation run at most two worker conversations through one `agents` MCP tool.

**Architecture:** The public MCP captures a normalized `x-request-id` and forwards it with `agents` actions over the existing local RPC. The persistent Mac local agent owns exact request correlation, durable broker lifecycle, and a loopback-only authenticated browser bridge; a narrow MV3 Chrome extension supplies ChatGPT request/conversation evidence and exactly-once command delivery/ACK recovery.

**Tech Stack:** Node.js 22+, TypeScript 6, Express/MCP SDK, Node `http`/`fs`/`crypto`, Zod 4, Vitest 4, Chrome Manifest V3 JavaScript.

**Spec:** `docs/superpowers/specs/2026-08-28-multi-agent-browser-integration-design.md`

## Global Constraints

- The existing public MCP remains the only public control plane.
- Browser bridge binds only to `127.0.0.1` and accepts only `chrome-extension://` origins.
- Exact normalized `x-request-id -> conversationId` is the only caller identity mechanism; conflicts are sticky and fail closed.
- No model-facing caller `conversationId` or authority-bearing worker ID exists.
- One active prime run; maximum two `invited`/`active` worker slots.
- Worker states exposed externally are exactly `invited`, `active`, `sleeping`, `failed`.
- Browser commands are exactly `bootstrap-worker` and `message-worker`; no generic browser automation endpoint exists.
- Existing GitHub/Gmail/local tool behavior and the exact lightweight MCP guidance remain unchanged.
- Reuse existing `local:read` / `local:write` OAuth scopes.
- Adapt only narrow concepts from Chat On Steroids 2.0.2 and retain MIT attribution for adapted portions.
- A real-browser identity preflight and E2E remain promotion gates even after automated implementation passes.

---

### Task 1: Request context and exact correlation

**Files:**
- Create: `src/agents/request-context.ts`
- Create: `src/agents/correlation.ts`
- Test: `tests/agents-correlation.test.ts`

**Interfaces:**
- Produces: `normalizeRequestIdHeader(value: string | string[] | undefined): string | null`.
- Produces: `CorrelationRegistry.observe(requestId: string, conversationId: string): Promise<"stored" | "same" | "conflict">`.
- Produces: `CorrelationRegistry.lookup(requestId: string): string | null`, `isConflicted(requestId: string): boolean`, `awaitConversation(requestId: string | null, timeoutMs: number): Promise<string | null>`.
- Registry is in-memory for live evidence; broker identity does not infer from any other state.

- [ ] **Step 1: Write failing request-normalization tests**

```ts
expect(normalizeRequestIdHeader("wfr_abc/attempt-1")).toBe("wfr_abc");
expect(normalizeRequestIdHeader(undefined)).toBeNull();
expect(normalizeRequestIdHeader(["a", "b"])).toBeNull();
expect(normalizeRequestIdHeader("bad value/1")).toBeNull();
```

- [ ] **Step 2: Run `npx vitest run tests/agents-correlation.test.ts` and verify RED because modules do not exist.**

- [ ] **Step 3: Implement `normalizeRequestIdHeader` with one-value, pre-`/`, length and character checks.**

- [ ] **Step 4: Add failing registry tests** proving same-owner idempotency, second-owner sticky conflict, lookup returning null after conflict, and an awaiter resolving only when the exact request ID is observed.

- [ ] **Step 5: Run the focused test and verify RED for missing registry behavior.**

- [ ] **Step 6: Implement the minimal exact correlation registry with per-request waiters and no fallback.**

- [ ] **Step 7: Run the focused test and verify GREEN.**

- [ ] **Step 8: Commit**

```bash
git add src/agents/request-context.ts src/agents/correlation.ts tests/agents-correlation.test.ts
git commit -m "feat: add exact agent request correlation"
```

### Task 2: Durable stores and broker lifecycle

**Files:**
- Create: `src/agents/types.ts`
- Create: `src/agents/store.ts`
- Create: `src/agents/bootstrap.ts`
- Create: `src/agents/broker.ts`
- Test: `tests/agents-broker.test.ts`

**Interfaces:**
- `WorkerState = "invited" | "active" | "sleeping" | "failed"`.
- `BrowserCommandSink.enqueueBootstrap(worker, sharedContext): Promise<{ id: string }>`.
- `BrowserCommandSink.enqueueMessage(worker, message): Promise<{ id: string }>`.
- `AgentBroker.handle(requestId, input)` resolves caller via `CorrelationRegistry` and dispatches actions.
- `AgentBroker.completeBrowserCommand(commandId, status, conversationId, error?)` commits browser delivery idempotently.
- `AgentBroker.snapshot()` returns run/worker state for tests/status.
- Durable writes use serialized atomic `writeFile(temp) -> rename(temp, target)`.

- [ ] **Step 1: Write failing broker tests** for one-worker spawn, two-worker spawn, third-slot rejection, prime establishment from proven caller, absent identity failure, worker-spawn rejection, stranger status/message rejection, and no caller worker ID on finish.

Representative setup:

```ts
const correlation = new CorrelationRegistry();
await correlation.observe("prime-r", "prime-c");
const sink = fakeCommandSink();
const broker = await AgentBroker.create({ correlation, storePath, identityTimeoutMs: 20, commandSink: sink });
const created = await broker.handle("prime-r", {
  action: "spawn",
  context: "shared",
  workers: [{ label: "interfaces", task: "Review interfaces" }],
});
expect(created.workers[0].state).toBe("invited");
```

- [ ] **Step 2: Run `npx vitest run tests/agents-broker.test.ts` and verify RED.**

- [ ] **Step 3: Implement types, atomic JSON store, bootstrap generator, and minimal broker spawn/status authorization.**

- [ ] **Step 4: Run focused tests and reach GREEN for spawn/status.**

- [ ] **Step 5: Add failing tests** for bootstrap ACK binding, conflicting conversation binding, finish routing by exact caller conversation, sleeping result retention, sleeping-worker message reactivation, active-slot accounting, rollback on command-enqueue failure, explicit command failure, duplicate semantic ACK idempotency, and restore from durable state.

- [ ] **Step 6: Run focused tests and verify RED.**

- [ ] **Step 7: Implement command completion, `finish`, `message`, slot reservation/rollback, persistence, and restore.**

- [ ] **Step 8: Verify focused tests GREEN.**

- [ ] **Step 9: Commit**

```bash
git add src/agents/types.ts src/agents/store.ts src/agents/bootstrap.ts src/agents/broker.ts tests/agents-broker.test.ts
git commit -m "feat: add durable local agent broker"
```

### Task 3: Loopback browser bridge and durable command protocol

**Files:**
- Create: `src/agents/browser-store.ts`
- Create: `src/agents/browser-bridge.ts`
- Test: `tests/agents-browser-bridge.test.ts`

**Interfaces:**
- `BrowserBridge` implements `BrowserCommandSink`.
- `BrowserBridge.start(): Promise<{ port: number }>` binds `127.0.0.1` only.
- `BrowserBridge.stop(): Promise<void>` closes timers/server.
- `GET /hello` is identification only.
- `POST /pair` issues/replaces a bridge bearer token after origin validation.
- `POST /correlations` accepts `{ conversationId, requestIds: string[] }` and feeds `CorrelationRegistry`.
- `POST /commands/redeem` accepts `{ id, client, conversationId? }`, durably leases one command, and returns only its narrow payload.
- `POST /commands/ack` accepts `{ id, client, status, conversationId?, error? }`, commits broker transition and durable receipt idempotently.

- [ ] **Step 1: Write failing HTTP tests** proving the server binds loopback; web/localhost/null origins are rejected; valid chrome-extension origin can `/hello` and `/pair`; invalid/missing bearer token is rejected on operational routes; unknown/generic routes like `/shell`, `/fs`, `/navigate`, `/click`, `/rpc` are 404.

- [ ] **Step 2: Run focused bridge tests and verify RED.**

- [ ] **Step 3: Implement bounded HTTP parsing, origin filter, pairing token generation/storage, timing-safe bearer verification, and bridge lifecycle.**

- [ ] **Step 4: Verify security-route tests GREEN.**

- [ ] **Step 5: Add failing command tests** for bootstrap enqueue, exact target on `message-worker`, one-document lease ownership, wrong-conversation refusal, duplicate ACK returning same receipt, changed-client/conversation replay refusal, command-body/queue bounds, timeout terminal failure, and restore of pending commands/receipts.

- [ ] **Step 6: Run focused tests and verify RED.**

- [ ] **Step 7: Implement durable command queue/receipts, browser URL opener injection, timeout sweep, and broker terminal callback.**

- [ ] **Step 8: Add failing `/correlations` tests** for exact confirmation and sticky conflict response.

- [ ] **Step 9: Implement correlation endpoint and verify all bridge tests GREEN.**

- [ ] **Step 10: Commit**

```bash
git add src/agents/browser-store.ts src/agents/browser-bridge.ts tests/agents-browser-bridge.test.ts
git commit -m "feat: add authenticated local browser bridge"
```

### Task 4: Wire broker into local agent RPC

**Files:**
- Modify: `src/local/agent.ts`
- Modify: `src/local/dispatcher.ts`
- Modify: `src/config.ts`
- Modify: `tests/helpers.ts`
- Modify: `.env.example`
- Test: `tests/local-dispatcher.test.ts`
- Test: `tests/local-agent.test.ts`
- Test: `tests/agents-config.test.ts`

**Interfaces:**
- `LocalExecutionServices` gains optional `agents?: AgentBroker`.
- Local RPC method `agents.call` accepts `{ requestId, input }` and delegates to the broker.
- Mac runtime config supplies `agentsStatePath`, `browserBridgeStatePath`, `browserBridgePort`, `browserBridgePortSpan`, `agentsIdentityTimeoutMs`, `browserCommandTimeoutMs`, `browserMaxBodyBytes`.
- `runLocalAgent` initializes correlation -> broker -> browser bridge, attaches bridge sink, starts bridge before polling, and closes bridge in `finally`.

- [ ] **Step 1: Write failing dispatcher/config/runtime tests** for `agents.call`, missing broker refusal, defaults/bounds, and bridge lifecycle injection.

- [ ] **Step 2: Run focused tests and verify RED.**

- [ ] **Step 3: Implement config fields and dispatcher seam, preserving every existing method.**

- [ ] **Step 4: Implement local-agent construction/lifecycle with dependency injection hooks sufficient for tests.**

- [ ] **Step 5: Run focused tests GREEN.**

- [ ] **Step 6: Commit**

```bash
git add src/local/agent.ts src/local/dispatcher.ts src/config.ts tests/helpers.ts .env.example tests/local-dispatcher.test.ts tests/local-agent.test.ts tests/agents-config.test.ts
git commit -m "feat: host agent orchestration on Mac local agent"
```

### Task 5: Add the one public `agents` MCP tool and request-ID ingress

**Files:**
- Create: `src/agents/mcp-tools.ts`
- Modify: `src/server.ts`
- Modify: `src/mcp.ts`
- Test: `tests/agents-mcp.test.ts`
- Test: `tests/http.test.ts`
- Test: `tests/mcp.test.ts`

**Interfaces:**
- `createGitHubMcpServer` accepts `requestContext?: { requestId: string | null }`.
- Raw HTTP ingress calls `normalizeRequestIdHeader(req.headers["x-request-id"])` once and passes it immutably to that request's MCP server.
- `registerAgentTools(server, { gateway, audit, requestContext })` registers exactly one `agents` tool.
- `status` requires `local:read`; mutations require `local:write`.
- Public handler forwards `gateway.request("agents.call", { requestId, input })` without accepting caller conversation identity.

- [ ] **Step 1: Write failing MCP tests** asserting `agents` is registered when the local gateway exists; schema has action-specific fields but no caller `conversationId` or finish `workerId`; `status` scope vs write scopes; exact request ID is forwarded; missing request ID reaches fail-closed local behavior.

- [ ] **Step 2: Run `npx vitest run tests/agents-mcp.test.ts tests/mcp.test.ts` and verify RED.**

- [ ] **Step 3: Implement the MCP tool registration and preserve the existing MCP instruction string byte-for-byte.**

- [ ] **Step 4: Add failing HTTP tests** for normalization of `x-request-id` at the raw Express ingress, including suffix removal and ambiguous/malformed failure.

- [ ] **Step 5: Run HTTP tests RED, then implement request-context injection in `src/server.ts`.**

- [ ] **Step 6: Run focused MCP/HTTP tests GREEN and confirm all existing tool schemas remain available.**

- [ ] **Step 7: Commit**

```bash
git add src/agents/mcp-tools.ts src/server.ts src/mcp.ts tests/agents-mcp.test.ts tests/http.test.ts tests/mcp.test.ts
git commit -m "feat: expose conversation-bound agents MCP tool"
```

### Task 6: Build the narrow MV3 Chrome extension

**Files:**
- Create: `extension/manifest.json`
- Create: `extension/background.js`
- Create: `extension/fiber.js`
- Create: `extension/chatgpt-dom.js`
- Create: `extension/content.js`
- Create: `tests/extension-background.test.ts`
- Create: `tests/extension-content.test.ts`

**Interfaces:**
- MAIN-world Fiber bridge returns only `{ requestId, conversationId?, conflict? }` evidence through a namespaced `window.postMessage` protocol.
- Background owns bridge token and implements `bridgeCall`, correlation forwarding, `redeem`, durable `ack` outbox, tab/conversation registry, and exact-tab handoff.
- Content observes route/evidence, handles marked commands, and uses `GEV3_DOM` safe composer helpers.

- [ ] **Step 1: Write failing background tests using a minimal fake `chrome` API** proving pairing token never goes to content, correlation payload contains no tool args/results, terminal ACK is stored before network delivery, a restarted service worker restores/retries the outbox, and an already-bound exact worker tab is preferred over a fallback tab.

- [ ] **Step 2: Run focused extension background tests RED.**

- [ ] **Step 3: Implement the minimal background worker with donor-derived durability concepts and source attribution.**

- [ ] **Step 4: Verify background tests GREEN.**

- [ ] **Step 5: Write failing Fiber/DOM/content tests** for request-ID allowlisting, conversation conflict refusal, fresh-vs-existing command fencing, preservation of existing user draft, exact target check before send, and ACK after accepted send.

- [ ] **Step 6: Run focused content tests RED.**

- [ ] **Step 7: Implement minimal Fiber traversal/evidence, DOM composer helpers, and content command transaction. Do not copy transcript, renderer, compaction, Goal, shell, filesystem, Electron, or generic control code.**

- [ ] **Step 8: Verify extension tests GREEN.**

- [ ] **Step 9: Commit**

```bash
git add extension tests/extension-background.test.ts tests/extension-content.test.ts
git commit -m "feat: add narrow ChatGPT worker extension"
```

### Task 7: Attribution, installation docs, and operational setup

**Files:**
- Create: `THIRD_PARTY_NOTICES.md`
- Modify: `README.md`
- Modify: `scripts/install-local-agent.mjs`
- Test: `tests/agents-docs.test.ts`

**Interfaces:**
- Notice names Chat On Steroids 2.0.2 / commit used for adaptation and includes the MIT copyright/permission notice.
- README documents unpacked extension loading, Mac-agent restart, fixed local security boundary, identity preflight, and manual certification steps.
- Installer ensures agent-state parent directories can be created by runtime; it does not expose the bridge publicly or copy secrets into the repository.

- [ ] **Step 1: Write failing documentation/notice tests** checking required security warnings, no generic browser-control claims, extension path, identity preflight, and MIT notice.

- [ ] **Step 2: Run focused docs tests RED.**

- [ ] **Step 3: Add notice, README instructions, and installer/env guidance.**

- [ ] **Step 4: Run docs tests GREEN.**

- [ ] **Step 5: Commit**

```bash
git add THIRD_PARTY_NOTICES.md README.md scripts/install-local-agent.mjs tests/agents-docs.test.ts
git commit -m "docs: document multi-agent browser integration"
```

### Task 8: Full adversarial verification and real-browser readiness report

**Files:**
- Modify tests only if a newly discovered implementation defect requires a test-first fix.

**Interfaces:**
- Automated gate: `npm run check`.
- Static negative-control searches prove browser bridge/extension do not expose generic local execution APIs.
- Manual promotion gate remains explicitly separate from automated completion.

- [ ] **Step 1: Run all new focused suites together.**

```bash
npx vitest run tests/agents-correlation.test.ts tests/agents-broker.test.ts tests/agents-browser-bridge.test.ts tests/agents-config.test.ts tests/agents-mcp.test.ts tests/extension-background.test.ts tests/extension-content.test.ts tests/agents-docs.test.ts
```

Expected: PASS.

- [ ] **Step 2: Run `npm run check`.**

Expected: typecheck PASS, all tests PASS, build PASS. If the known PTY timing test flakes, reproduce it independently before diagnosing; do not mask unrelated failure.

- [ ] **Step 3: Run negative-control searches.**

```bash
grep -RInE '/(shell|fs|filesystem|terminal|process|navigate|click|javascript|execute)\b' src/agents extension || true
grep -RInE 'conversationId.*input|workerId.*finish' src/agents tests || true
```

Inspect every hit; only internal conversation fields/test assertions are permitted, never authority-bearing model inputs or bridge routes.

- [ ] **Step 4: Verify Git state and diff.**

```bash
git status --short
git diff --check
git log --oneline --decorate -12
```

- [ ] **Step 5: Run a local bridge smoke test** that starts the built local bridge on loopback, confirms `/hello`, confirms a web Origin is forbidden, and stops it without leaving a process.

- [ ] **Step 6: Write the readiness report in the final response:** automated implementation/test status; exact branch/HEAD; any remaining blocker. Do not claim Milestone 1 promotion until the browser extension is loaded against real ChatGPT and the live identity/E2E certification from the spec is reproduced.
