import { readFile } from "node:fs/promises";
import { join } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

const root = join(process.cwd(), "extension");

async function loadClassic(name: string, extra: Record<string, unknown> = {}) {
  const code = await readFile(join(root, name), "utf8");
  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    ...extra,
  });
  vm.runInContext(code, context, { filename: name });
  return context as Record<string, any>;
}

describe("MAIN-world Fiber identity helper", () => {
  it("emits only allowlisted request/conversation evidence and never connector arguments", async () => {
    const replies: unknown[] = [];
    const listeners: Record<string, Function> = {};
    const windowObject: Record<string, any> = {
      addEventListener(type: string, handler: Function) { listeners[type] = handler; },
      postMessage(value: unknown) { replies.push(value); },
    };
    const messages = [
      {
        id: "message-1",
        metadata: { request_id: "wfr_safe_request", arbitrary: "TOP-SECRET" },
        content: { text: '{"path":"/GitHub Editor v3/tool","args":{"password":"TOP-SECRET"}}' },
      },
      { id: "message-2", metadata: { request_id: "wfr_second" }, recipient: "all" },
    ];
    const turnFiber = {
      memoizedProps: { turn: { conversationId: "conversation-12345678", messages } },
      return: null,
    };
    const section: Record<string, unknown> = { "__reactFiber$test": { return: turnFiber } };
    const documentObject = { querySelectorAll: () => [section] };

    await loadClassic("fiber.js", { window: windowObject, document: documentObject });
    listeners.message!({
      source: windowObject,
      data: { source: "gev3-content", type: "gev3-fiber-read", nonce: "nonce-12345678" },
    });

    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      source: "gev3-fiber",
      type: "gev3-fiber-evidence",
      nonce: "nonce-12345678",
      turns: [{ conversationId: "conversation-12345678", conflict: false, requestIds: ["wfr_safe_request", "wfr_second"] }],
    });
    const serialized = JSON.stringify(replies[0]);
    expect(serialized).not.toContain("TOP-SECRET");
    expect(serialized).not.toContain("password");
    expect(serialized).not.toContain("content");
    expect(serialized).not.toContain("args");
  });

  it("marks contradictory conversation evidence instead of choosing one", async () => {
    const replies: unknown[] = [];
    const listeners: Record<string, Function> = {};
    const windowObject: Record<string, any> = {
      addEventListener(type: string, handler: Function) { listeners[type] = handler; },
      postMessage(value: unknown) { replies.push(value); },
    };
    const parent = {
      memoizedProps: { conversationId: "conversation-bbbbbbbb" },
      return: null,
    };
    const child = {
      memoizedProps: { turn: { conversationId: "conversation-aaaaaaaa", messages: [{ metadata: { request_id: "wfr_request" } }] } },
      return: parent,
    };
    const section: Record<string, unknown> = { "__reactFiber$test": { return: child } };
    await loadClassic("fiber.js", { window: windowObject, document: { querySelectorAll: () => [section] } });
    listeners.message!({ source: windowObject, data: { source: "gev3-content", type: "gev3-fiber-read", nonce: "nonce-conflict" } });
    expect(replies[0]).toMatchObject({ turns: [{ conversationId: null, conflict: true, requestIds: ["wfr_request"] }] });
  });
});

describe("ChatGPT DOM submission boundary", () => {
  it("refuses to overwrite an existing human draft", async () => {
    const composer = {
      isConnected: true,
      textContent: "human draft",
      getAttribute: () => null,
      focus: vi.fn(),
      dispatchEvent: vi.fn(),
    };
    const documentObject = {
      querySelector(selector: string) {
        if (selector === "#prompt-textarea") return composer;
        return null;
      },
      execCommand: vi.fn(),
    };
    const context = await loadClassic("chatgpt-dom.js", {
      document: documentObject,
      location: { pathname: "/c/conversation-12345678" },
      InputEvent: class {},
      KeyboardEvent: class {},
      MutationObserver: class { observe() {} disconnect() {} },
    });
    expect(context.GEV3_DOM.conversationId()).toBe("conversation-12345678");
    expect(context.GEV3_DOM.composerSubmitReady()).toBe(false);
    expect(context.GEV3_DOM.insertPrompt("worker prompt")).toBe(false);
    expect(composer.textContent).toBe("human draft");
    expect(documentObject.execCommand).not.toHaveBeenCalled();
  });
});

describe("content-script command transaction", () => {
  async function factory() {
    const context = await loadClassic("content.js", {
      __GEV3_NO_AUTOSTART__: true,
    });
    return context.GEV3_CONTENT.createContentController;
  }

  it("does not redeem while the exact chat has a non-empty or otherwise unready composer", async () => {
    const create = await factory();
    const runtimeMessage = vi.fn();
    const controller = create({
      runtimeMessage,
      dom: {
        conversationId: () => "conversation-worker-123",
        waitForSubmitReady: async () => false,
      },
      sleep: async () => undefined,
    });
    await expect(controller.executeCommand("command-12345678")).resolves.toMatchObject({ ok: false, deferred: true });
    expect(runtimeMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "redeem" }));
  });

  it("fences a worker message to the exact conversation and durably marks it before ACK", async () => {
    const create = await factory();
    const calls: Array<Record<string, unknown>> = [];
    const runtimeMessage = vi.fn(async (message: Record<string, unknown>) => {
      calls.push(message);
      if (message.type === "recovery-get") return { ok: true, marker: null };
      if (message.type === "redeem") return {
        ok: true,
        data: { command: { id: "command-12345678", type: "message-worker", text: "Check another edge case", conversationId: "conversation-worker-123" } },
      };
      return { ok: true };
    });
    const insertPrompt = vi.fn(() => true);
    const send = vi.fn(async () => true);
    const controller = create({
      runtimeMessage,
      dom: {
        conversationId: () => "conversation-worker-123",
        waitForSubmitReady: async () => true,
        composerSubmitReady: () => true,
        insertPrompt,
        composerText: () => "Check another edge case",
        send,
        clearOwnedPrompt: vi.fn(),
      },
      sleep: async () => undefined,
    });

    await expect(controller.executeCommand("command-12345678")).resolves.toMatchObject({ ok: true, sent: true });
    expect(insertPrompt).toHaveBeenCalledWith("Check another edge case");
    expect(send).toHaveBeenCalledTimes(1);
    expect(calls.map((call) => call.type)).toEqual(["recovery-get", "redeem", "recovery-set", "ack", "recovery-clear"]);
    expect(calls[2]).toMatchObject({ type: "recovery-set", phase: "sent", conversationId: "conversation-worker-123" });
    expect(calls[3]).toMatchObject({ type: "ack", status: "sent", conversationId: "conversation-worker-123" });
  });

  it("never resubmits a command whose irreversible send is already in durable recovery state", async () => {
    const create = await factory();
    const calls: Array<Record<string, unknown>> = [];
    const runtimeMessage = vi.fn(async (message: Record<string, unknown>) => {
      calls.push(message);
      if (message.type === "recovery-get") return { ok: true, marker: { phase: "sent", conversationId: "conversation-worker-123" } };
      return { ok: true };
    });
    const insertPrompt = vi.fn();
    const send = vi.fn();
    const controller = create({
      runtimeMessage,
      dom: {
        conversationId: () => "conversation-worker-123",
        waitForSubmitReady: async () => true,
        insertPrompt,
        send,
      },
      sleep: async () => undefined,
    });

    await expect(controller.executeCommand("command-12345678")).resolves.toMatchObject({ ok: true, recovered: true });
    expect(calls.map((call) => call.type)).toEqual(["recovery-get", "ack", "recovery-clear"]);
    expect(insertPrompt).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("submits a fresh bootstrap once, waits for its concrete conversation, then ACKs that exact route", async () => {
    const create = await factory();
    let route: string | null = null;
    const calls: Array<Record<string, unknown>> = [];
    const runtimeMessage = vi.fn(async (message: Record<string, unknown>) => {
      calls.push(message);
      if (message.type === "recovery-get") return { ok: true, marker: null };
      if (message.type === "redeem") return {
        ok: true,
        data: { command: { id: "command-bootstrap", type: "bootstrap-worker", text: "bootstrap text", conversationId: null } },
      };
      return { ok: true };
    });
    const controller = create({
      runtimeMessage,
      dom: {
        conversationId: () => route,
        waitForSubmitReady: async () => true,
        composerSubmitReady: () => true,
        insertPrompt: vi.fn(() => true),
        composerText: () => "bootstrap text",
        send: vi.fn(async () => { route = "conversation-new-123"; return true; }),
        clearOwnedPrompt: vi.fn(),
      },
      sleep: async () => undefined,
    });

    await expect(controller.executeCommand("command-bootstrap")).resolves.toMatchObject({ ok: true, sent: true, conversationId: "conversation-new-123" });
    expect(calls.map((call) => call.type)).toEqual(["recovery-get", "redeem", "recovery-set", "recovery-set", "ack", "recovery-clear"]);
    expect(calls[2]).toMatchObject({ phase: "sent_pending_route" });
    expect(calls[3]).toMatchObject({ phase: "sent", conversationId: "conversation-new-123" });
  });

  it("correlates only non-conflicted Fiber evidence for the exact current route", async () => {
    const create = await factory();
    const runtimeMessage = vi.fn(async () => ({ ok: true }));
    const controller = create({ runtimeMessage, dom: { conversationId: () => "conversation-current" }, sleep: async () => undefined });
    await controller.correlateTurns([
      { conversationId: "conversation-current", conflict: false, requestIds: ["wfr_one", "wfr_two"] },
      { conversationId: "conversation-other", conflict: false, requestIds: ["wfr_wrong"] },
      { conversationId: "conversation-current", conflict: true, requestIds: ["wfr_conflict"] },
      { conversationId: null, conflict: false, requestIds: ["wfr_unowned"] },
    ]);
    expect(runtimeMessage).toHaveBeenCalledTimes(1);
    expect(runtimeMessage).toHaveBeenCalledWith({
      type: "correlate",
      conversationId: "conversation-current",
      requestIds: ["wfr_one", "wfr_two"],
    });
  });
});
