import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentBroker, type BrowserCommandSink } from "../src/agents/broker.js";
import { CorrelationRegistry } from "../src/agents/correlation.js";

function commandSink(overrides: Partial<BrowserCommandSink> = {}): BrowserCommandSink {
  let sequence = 0;
  return {
    async enqueueBootstrap() {
      sequence += 1;
      return { id: `bootstrap-${sequence}` };
    },
    async enqueueMessage() {
      sequence += 1;
      return { id: `message-${sequence}` };
    },
    ...overrides,
  };
}

async function fixture(sink = commandSink()) {
  const directory = await mkdtemp(join(tmpdir(), "agents-broker-"));
  const storePath = join(directory, "broker.json");
  const correlation = new CorrelationRegistry();
  const broker = await AgentBroker.create({
    correlation,
    storePath,
    identityTimeoutMs: 15,
    commandSink: sink,
  });
  return { broker, correlation, storePath, sink };
}

async function prime(f: Awaited<ReturnType<typeof fixture>>, requestId = "prime-r", conversationId = "prime-c") {
  f.correlation.observe(requestId, conversationId);
  return { requestId, conversationId };
}

async function spawnOne(f: Awaited<ReturnType<typeof fixture>>) {
  const owner = await prime(f);
  const result = await f.broker.handle(owner.requestId, {
    action: "spawn",
    context: "Shared architecture context",
    workers: [{ label: "interfaces", task: "Review interfaces" }],
  });
  return { owner, result, worker: result.workers[0]! };
}

describe("AgentBroker", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("establishes the proven first spawn caller as prime and reserves one invited slot", async () => {
    const f = await fixture();
    const { owner, result, worker } = await spawnOne(f);

    expect(result.primeConversationId).toBe(owner.conversationId);
    expect(result.activeSlots).toBe(1);
    expect(worker).toMatchObject({ label: "interfaces", state: "invited", conversationId: null });
    expect(worker.browserCommandId).toBe("bootstrap-1");
  });

  it("atomically reserves two workers and rejects a third active slot", async () => {
    const f = await fixture();
    const owner = await prime(f);
    const result = await f.broker.handle(owner.requestId, {
      action: "spawn",
      workers: [
        { label: "one", task: "Task one" },
        { label: "two", task: "Task two" },
      ],
    });
    expect(result.activeSlots).toBe(2);
    await expect(f.broker.handle(owner.requestId, {
      action: "spawn",
      workers: [{ label: "three", task: "Task three" }],
    })).rejects.toMatchObject({ code: "AGENT_CAPACITY_REACHED" });
    expect(f.broker.snapshot().workers).toHaveLength(2);
  });

  it("fails closed when the request cannot be tied to one conversation", async () => {
    const f = await fixture();
    await expect(f.broker.handle("missing-r", {
      action: "spawn",
      workers: [{ label: "one", task: "Task one" }],
    })).rejects.toMatchObject({ code: "AGENT_IDENTITY_LOST" });

    f.correlation.observe("conflict-r", "a");
    f.correlation.observe("conflict-r", "b");
    await expect(f.broker.handle("conflict-r", { action: "status" })).rejects.toMatchObject({ code: "AGENT_IDENTITY_LOST" });
  });

  it("rejects worker spawn/status/message and stranger run inspection", async () => {
    const f = await fixture();
    const { owner, worker } = await spawnOne(f);
    await f.broker.completeBrowserCommand(worker.browserCommandId!, "sent", "worker-c");
    f.correlation.observe("worker-r", "worker-c");
    f.correlation.observe("stranger-r", "stranger-c");

    await expect(f.broker.handle("worker-r", {
      action: "spawn",
      workers: [{ label: "nested", task: "No" }],
    })).rejects.toMatchObject({ code: "WORKER_ACTION_FORBIDDEN" });
    await expect(f.broker.handle("worker-r", { action: "status" })).rejects.toMatchObject({ code: "WORKER_ACTION_FORBIDDEN" });
    await expect(f.broker.handle("worker-r", { action: "message", worker: worker.id, message: "No" })).rejects.toMatchObject({ code: "WORKER_ACTION_FORBIDDEN" });
    await expect(f.broker.handle("stranger-r", { action: "status" })).rejects.toMatchObject({ code: "AGENT_ACCESS_DENIED" });
    await expect(f.broker.handle("stranger-r", { action: "message", worker: worker.id, message: "No" })).rejects.toMatchObject({ code: "AGENT_ACCESS_DENIED" });

    const status = await f.broker.handle(owner.requestId, { action: "status" });
    expect(status.workers[0]?.state).toBe("active");
  });

  it("binds a bootstrap only to its exact command and refuses conversation impersonation", async () => {
    const f = await fixture();
    const { worker } = await spawnOne(f);

    await expect(f.broker.completeBrowserCommand("wrong-command", "sent", "worker-c")).rejects.toMatchObject({ code: "UNKNOWN_BROWSER_COMMAND" });
    await f.broker.completeBrowserCommand(worker.browserCommandId!, "sent", "worker-c");
    expect(f.broker.snapshot().workers[0]).toMatchObject({ state: "active", conversationId: "worker-c" });

    const owner = await prime(f, "prime-second-r", "prime-c");
    const second = await f.broker.handle(owner.requestId, {
      action: "spawn",
      workers: [{ label: "other", task: "Other task" }],
    });
    await expect(f.broker.completeBrowserCommand(second.workers[1]!.browserCommandId!, "sent", "worker-c"))
      .rejects.toMatchObject({ code: "WORKER_CONVERSATION_CONFLICT" });
  });

  it("routes finish by the proven worker conversation with no worker-id authority input", async () => {
    const f = await fixture();
    const { owner, worker } = await spawnOne(f);
    await f.broker.completeBrowserCommand(worker.browserCommandId!, "sent", "worker-c");
    f.correlation.observe("worker-finish-r", "worker-c");

    const finished = await f.broker.handle("worker-finish-r", { action: "finish", result: "Reviewed interfaces; no blockers." });
    expect(finished).toMatchObject({ worker: worker.id, state: "sleeping", result: "Reviewed interfaces; no blockers." });

    const status = await f.broker.handle(owner.requestId, { action: "status" });
    expect(status.activeSlots).toBe(0);
    expect(status.workers[0]).toMatchObject({ state: "sleeping", latestResult: "Reviewed interfaces; no blockers." });
  });

  it("reactivates a sleeping worker in its exact conversation and accounts the slot", async () => {
    const enqueueMessage = vi.fn(async () => ({ id: "message-command" }));
    const f = await fixture(commandSink({ enqueueMessage }));
    const { owner, worker } = await spawnOne(f);
    await f.broker.completeBrowserCommand(worker.browserCommandId!, "sent", "worker-c");
    f.correlation.observe("finish-r", "worker-c");
    await f.broker.handle("finish-r", { action: "finish", result: "done" });

    const messaged = await f.broker.handle(owner.requestId, {
      action: "message",
      worker: worker.id,
      message: "Check one more edge case.",
    });
    expect(messaged).toMatchObject({ worker: worker.id, state: "invited", browserCommandId: "message-command" });
    expect(enqueueMessage).toHaveBeenCalledWith(expect.objectContaining({ id: worker.id, conversationId: "worker-c" }), "Check one more edge case.");
    expect(f.broker.snapshot().activeSlots).toBe(1);

    await f.broker.completeBrowserCommand("message-command", "sent", "worker-c");
    expect(f.broker.snapshot().workers[0]?.state).toBe("active");
  });

  it("rolls a failed message-command creation back to sleeping without leaking a slot", async () => {
    const f = await fixture(commandSink({
      async enqueueMessage() {
        throw new Error("browser unavailable");
      },
    }));
    const { owner, worker } = await spawnOne(f);
    await f.broker.completeBrowserCommand(worker.browserCommandId!, "sent", "worker-c");
    f.correlation.observe("finish-r", "worker-c");
    await f.broker.handle("finish-r", { action: "finish", result: "done" });

    await expect(f.broker.handle(owner.requestId, {
      action: "message",
      worker: worker.id,
      message: "retry",
    })).rejects.toMatchObject({ code: "BROWSER_COMMAND_FAILED" });
    expect(f.broker.snapshot()).toMatchObject({ activeSlots: 0, workers: [expect.objectContaining({ state: "sleeping" })] });
  });

  it("marks explicit browser delivery failure and releases the slot", async () => {
    const f = await fixture();
    const { worker } = await spawnOne(f);
    await f.broker.completeBrowserCommand(worker.browserCommandId!, "failed", null, "composer unavailable");
    expect(f.broker.snapshot()).toMatchObject({
      activeSlots: 0,
      workers: [expect.objectContaining({ state: "failed", lastError: "composer unavailable" })],
    });
  });

  it("makes duplicate terminal browser completion idempotent", async () => {
    const f = await fixture();
    const { worker } = await spawnOne(f);
    const first = await f.broker.completeBrowserCommand(worker.browserCommandId!, "sent", "worker-c");
    const second = await f.broker.completeBrowserCommand(worker.browserCommandId!, "sent", "worker-c");
    expect(second).toEqual(first);
    expect(f.broker.snapshot().workers[0]).toMatchObject({ state: "active", conversationId: "worker-c" });
  });

  it("restores durable run ownership, results, and bindings", async () => {
    const f = await fixture();
    const { worker } = await spawnOne(f);
    await f.broker.completeBrowserCommand(worker.browserCommandId!, "sent", "worker-c");
    f.correlation.observe("finish-r", "worker-c");
    await f.broker.handle("finish-r", { action: "finish", result: "persisted result" });

    const restored = await AgentBroker.create({
      correlation: f.correlation,
      storePath: f.storePath,
      identityTimeoutMs: 15,
      commandSink: commandSink(),
    });
    expect(restored.snapshot()).toMatchObject({
      primeConversationId: "prime-c",
      activeSlots: 0,
      workers: [expect.objectContaining({ conversationId: "worker-c", state: "sleeping", latestResult: "persisted result" })],
    });
  });
});
