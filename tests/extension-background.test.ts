import { describe, expect, it, vi } from "vitest";

async function backgroundModule() {
  // @ts-expect-error The unpacked MV3 runtime is intentionally plain JavaScript.
  return await import("../extension/background.js");
}

type StorageArea = {
  data: Record<string, unknown>;
  get(keys?: string | string[] | Record<string, unknown>): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
};

function storageArea(initial: Record<string, unknown> = {}): StorageArea {
  const data = { ...initial };
  return {
    data,
    async get(keys) {
      if (keys === undefined || keys === null) return { ...data };
      const wanted = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      return Object.fromEntries(wanted.filter((key) => key in data).map((key) => [key, data[key]]));
    },
    async set(values) { Object.assign(data, values); },
    async remove(keys) {
      for (const key of typeof keys === "string" ? [keys] : keys) delete data[key];
    },
  };
}

function fakeChrome(options: {
  local?: Record<string, unknown>;
  session?: Record<string, unknown>;
  tabs?: Array<{ id: number; url?: string }>;
  tabResponses?: Record<number, unknown>;
} = {}) {
  const local = storageArea(options.local);
  const session = storageArea(options.session);
  const listeners: Array<(message: unknown, sender: unknown, sendResponse: (value: unknown) => void) => boolean | void> = [];
  const sendMessage = vi.fn(async (tabId: number, message: unknown) => options.tabResponses?.[tabId] ?? { accepted: false, message });
  const api = {
    runtime: {
      getManifest: () => ({ version: "0.1.0" }),
      onMessage: { addListener: (listener: typeof listeners[number]) => listeners.push(listener) },
    },
    storage: { local, session },
    tabs: {
      query: vi.fn(async () => options.tabs ?? []),
      sendMessage,
    },
  };
  return { api, local, session, listeners, sendMessage };
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("narrow MV3 background bridge", () => {
  it("keeps the browser bearer token in the service worker and never returns it to content scripts", async () => {
    const { createBackgroundController } = await backgroundModule();
    const chrome = fakeChrome({ local: { gev3Bridge: { port: 17831, token: "secret-browser-token" } } });
    const fetchSpy = vi.fn(async (input: Parameters<typeof fetch>[0], _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/correlations")) return jsonResponse(200, { complete: true, confirmed: ["wfr_request"], conflicts: [] });
      throw new Error(`unexpected ${url}`);
    });
    const controller = createBackgroundController({ chromeApi: chrome.api, fetchImpl: fetchSpy as unknown as typeof fetch, ports: [17831] });
    await controller.start();

    const result = await controller.handleMessage({
      type: "correlate",
      conversationId: "conversation-12345678",
      requestIds: ["wfr_request"],
    }, { tab: { id: 1, url: "https://chatgpt.com/c/conversation-12345678" }, documentId: "document-a" });

    expect(result).toMatchObject({ ok: true, data: { complete: true } });
    expect(JSON.stringify(result)).not.toContain("secret-browser-token");
    const operational = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    expect((operational.headers as Record<string, string>).authorization).toBe("Bearer secret-browser-token");
  });

  it("persists a terminal command ACK before the first network attempt", async () => {
    const { createBackgroundController } = await backgroundModule();
    const chrome = fakeChrome({ local: { gev3Bridge: { port: 17831, token: "secret" } } });
    const snapshots: unknown[] = [];
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      if (String(input).endsWith("/commands/ack")) {
        snapshots.push(structuredClone(chrome.local.data.gev3AckOutbox));
        return jsonResponse(200, { final: true, committed: true });
      }
      throw new Error("unexpected request");
    }) as typeof fetch;
    const controller = createBackgroundController({ chromeApi: chrome.api, fetchImpl, ports: [17831] });
    await controller.start();

    const result = await controller.handleMessage({
      type: "ack",
      id: "command-1",
      client: "document-a",
      status: "sent",
      conversationId: "conversation-12345678",
    }, { tab: { id: 1 }, documentId: "document-a" });

    expect(result).toMatchObject({ ok: true });
    expect(snapshots).toEqual([[expect.objectContaining({ id: "command-1", status: "sent" })]]);
    expect(chrome.local.data.gev3AckOutbox).toEqual([]);
  });

  it("replays a durable ACK outbox after service-worker restart without reopening command redemption", async () => {
    const { createBackgroundController } = await backgroundModule();
    const chrome = fakeChrome({ local: { gev3Bridge: { port: 17831, token: "secret" } } });
    const firstFetch = vi.fn(async () => { throw new TypeError("network down"); }) as typeof fetch;
    const first = createBackgroundController({ chromeApi: chrome.api, fetchImpl: firstFetch, ports: [17831] });
    await first.start();
    await first.handleMessage({
      type: "ack",
      id: "command-restart",
      client: "document-a",
      status: "sent",
      conversationId: "conversation-12345678",
    }, { tab: { id: 1 }, documentId: "document-a" });
    expect(chrome.local.data.gev3AckOutbox).toEqual([expect.objectContaining({ id: "command-restart" })]);

    const secondFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      expect(String(input)).toContain("/commands/ack");
      return jsonResponse(200, { final: true, committed: true });
    }) as typeof fetch;
    const second = createBackgroundController({ chromeApi: chrome.api, fetchImpl: secondFetch, ports: [17831] });
    await second.start();

    expect(secondFetch).toHaveBeenCalledTimes(1);
    expect(chrome.local.data.gev3AckOutbox).toEqual([]);
  });

  it("stores only allowlisted correlation fields and strips untrusted extras before forwarding", async () => {
    const { createBackgroundController } = await backgroundModule();
    const chrome = fakeChrome({ local: { gev3Bridge: { port: 17831, token: "secret" } } });
    const bodies: unknown[] = [];
    const fetchImpl = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return jsonResponse(200, { complete: true, confirmed: ["wfr_request"], conflicts: [] });
    }) as typeof fetch;
    const controller = createBackgroundController({ chromeApi: chrome.api, fetchImpl, ports: [17831] });
    await controller.start();

    await controller.handleMessage({
      type: "correlate",
      conversationId: "conversation-12345678",
      requestIds: ["wfr_request"],
      toolArguments: { secret: "must-not-cross" },
      result: "also-secret",
      metadata: { arbitrary: true },
    }, { tab: { id: 4 }, documentId: "doc" });

    expect(bodies).toEqual([{ conversationId: "conversation-12345678", requestIds: ["wfr_request"] }]);
  });

  it("prefers an already-bound exact worker tab over a newly opened fallback tab", async () => {
    const { createBackgroundController } = await backgroundModule();
    const chrome = fakeChrome({
      local: { gev3Bridge: { port: 17831, token: "secret" } },
      session: { gev3TabConversations: { "11": "conversation-worker-123", "22": "conversation-worker-999" } },
      tabs: [
        { id: 11, url: "https://chatgpt.com/c/conversation-worker-123" },
        { id: 22, url: "https://chatgpt.com/c/conversation-worker-999?gev3_agent=command-1" },
      ],
      tabResponses: { 11: { accepted: true } },
    });
    const controller = createBackgroundController({ chromeApi: chrome.api, fetchImpl: vi.fn() as unknown as typeof fetch, ports: [17831] });
    await controller.start();

    const result = await controller.handleMessage({
      type: "prepare-command",
      id: "command-1",
      targetConversationId: "conversation-worker-123",
    }, { tab: { id: 22, url: "https://chatgpt.com/c/conversation-worker-123?gev3_agent=command-1" }, documentId: "fallback-doc" });

    expect(result).toEqual({ ok: true, preferredElsewhere: true, tabId: 11 });
    expect(chrome.sendMessage).toHaveBeenCalledWith(11, { type: "run-command", id: "command-1" });
  });
});
