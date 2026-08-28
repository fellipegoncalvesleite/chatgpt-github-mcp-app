import { describe, expect, it } from "vitest";
import { CorrelationRegistry } from "../src/agents/correlation.js";
import { normalizeRequestIdHeader } from "../src/agents/request-context.js";

describe("agent request identity", () => {
  it("normalizes the exact ChatGPT request-id join key", () => {
    expect(normalizeRequestIdHeader("wfr_abc-123/attempt-1")).toBe("wfr_abc-123");
    expect(normalizeRequestIdHeader(["one_value/2"])).toBe("one_value");
  });

  it("fails closed for absent, ambiguous, or malformed request ids", () => {
    expect(normalizeRequestIdHeader(undefined)).toBeNull();
    expect(normalizeRequestIdHeader([])).toBeNull();
    expect(normalizeRequestIdHeader(["a", "b"])).toBeNull();
    expect(normalizeRequestIdHeader("   ")).toBeNull();
    expect(normalizeRequestIdHeader("bad value/1")).toBeNull();
    expect(normalizeRequestIdHeader("a".repeat(101))).toBeNull();
  });

  it("stores same-owner evidence idempotently", () => {
    const registry = new CorrelationRegistry();
    expect(registry.observe("request-1", "conversation-a")).toBe("stored");
    expect(registry.observe("request-1", "conversation-a")).toBe("same");
    expect(registry.lookup("request-1")).toBe("conversation-a");
    expect(registry.isConflicted("request-1")).toBe(false);
  });

  it("makes contradictory ownership sticky and unresolved", () => {
    const registry = new CorrelationRegistry();
    expect(registry.observe("request-1", "conversation-a")).toBe("stored");
    expect(registry.observe("request-1", "conversation-b")).toBe("conflict");
    expect(registry.lookup("request-1")).toBeNull();
    expect(registry.isConflicted("request-1")).toBe(true);
    expect(registry.observe("request-1", "conversation-a")).toBe("conflict");
    expect(registry.lookup("request-1")).toBeNull();
  });

  it("waits only for the exact request id", async () => {
    const registry = new CorrelationRegistry();
    const awaiting = registry.awaitConversation("request-target", 200);
    registry.observe("request-other", "conversation-wrong");
    setTimeout(() => registry.observe("request-target", "conversation-right"), 10);
    await expect(awaiting).resolves.toBe("conversation-right");
  });

  it("returns null on timeout, missing evidence, or conflict", async () => {
    const registry = new CorrelationRegistry();
    await expect(registry.awaitConversation(null, 10)).resolves.toBeNull();
    await expect(registry.awaitConversation("missing", 5)).resolves.toBeNull();
    registry.observe("conflicted", "conversation-a");
    registry.observe("conflicted", "conversation-b");
    await expect(registry.awaitConversation("conflicted", 50)).resolves.toBeNull();
  });
});
