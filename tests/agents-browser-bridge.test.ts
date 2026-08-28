import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserBridge, type BrowserCommandAuthority } from "../src/agents/browser-bridge.js";
import { CorrelationRegistry } from "../src/agents/correlation.js";
import type { WorkerRecord } from "../src/agents/types.js";

const EXTENSION_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const running: BrowserBridge[] = [];

function worker(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    id: "worker-1",
    label: "interfaces",
    task: "Review interfaces",
    conversationId: null,
    state: "invited",
    latestResult: null,
    browserCommandId: null,
    browserCommandType: "bootstrap-worker",
    completedBrowserCommands: [],
    lastError: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

async function fixture(options: {
  commandTimeoutMs?: number;
  maxCommands?: number;
  maxBodyBytes?: number;
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "agents-bridge-"));
  const correlation = new CorrelationRegistry();
  const completeBrowserCommand = vi.fn(async (commandId: string, status: "sent" | "failed", conversationId: string | null) => ({
    worker: "worker-1", commandId, state: status === "sent" ? "active" : "failed", conversationId,
  }));
  const authority: BrowserCommandAuthority = { completeBrowserCommand };
  const opened: string[] = [];
  const bridge = await BrowserBridge.create({
    correlation,
    authority,
    statePath: join(directory, "bridge.json"),
    port: 0,
    portSpan: 1,
    commandTimeoutMs: options.commandTimeoutMs ?? 90_000,
    maxBodyBytes: options.maxBodyBytes ?? 16_384,
    maxCommands: options.maxCommands ?? 20,
    maxReceipts: 64,
    openBrowser: async (url) => { opened.push(url); },
  });
  const started = await bridge.start();
  running.push(bridge);
  const base = `http://127.0.0.1:${started.port}`;
  return { bridge, base, correlation, completeBrowserCommand, opened, directory };
}

async function request(base: string, path: string, init: RequestInit = {}) {
  return fetch(`${base}${path}`, {
    ...init,
    headers: {
      Origin: EXTENSION_ORIGIN,
      ...(init.headers ?? {}),
    },
  });
}

async function pair(base: string): Promise<string> {
  const response = await request(base, "/pair", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
  expect(response.status).toBe(200);
  const data = await response.json() as { token: string };
  expect(data.token.length).toBeGreaterThan(30);
  return data.token;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((bridge) => bridge.stop()));
});

describe("BrowserBridge security", () => {
  it("binds only loopback and accepts hello/pair only from a Chrome extension origin", async () => {
    const f = await fixture();
    expect(f.bridge.address()?.address).toBe("127.0.0.1");
    expect((await request(f.base, "/hello")).status).toBe(200);

    for (const origin of ["https://chatgpt.com", "http://localhost:3000", "null"]) {
      const response = await fetch(`${f.base}/hello`, { headers: { Origin: origin } });
      expect(response.status).toBe(403);
    }
  });

  it("requires the separate browser bearer token on every operational route", async () => {
    const f = await fixture();
    const token = await pair(f.base);
    expect((await request(f.base, "/correlations", { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status).toBe(401);
    expect((await request(f.base, "/correlations", { method: "POST", body: "{}", headers: auth("wrong-token") })).status).toBe(401);
    expect((await request(f.base, "/correlations", { method: "POST", body: "{}", headers: auth(token) })).status).not.toBe(401);
  });

  it("exposes no generic browser, filesystem, shell, process, or terminal routes", async () => {
    const f = await fixture();
    const token = await pair(f.base);
    for (const path of ["/rpc", "/navigate", "/click", "/javascript", "/execute", "/shell", "/fs", "/filesystem", "/process", "/terminal"]) {
      const response = await request(f.base, path, { method: "POST", body: "{}", headers: auth(token) });
      expect(response.status).toBe(404);
    }
  });

  it("rejects oversized bodies before parsing", async () => {
    const f = await fixture({ maxBodyBytes: 32 });
    const token = await pair(f.base);
    const response = await request(f.base, "/correlations", {
      method: "POST",
      body: JSON.stringify({ conversationId: "conversation-123", requestIds: ["x".repeat(100)] }),
      headers: auth(token),
    });
    expect(response.status).toBe(413);
  });
});

describe("BrowserBridge exact command protocol", () => {
  it("durably leases one bootstrap to one browser document and commits duplicate ACK exactly once", async () => {
    const f = await fixture();
    const command = await f.bridge.enqueueBootstrap(worker(), "shared");
    expect(f.opened).toHaveLength(1);
    expect(f.opened[0]).toContain(command.id);
    const token = await pair(f.base);

    const redeem = await request(f.base, "/commands/redeem", {
      method: "POST",
      body: JSON.stringify({ id: command.id, client: "document-a" }),
      headers: auth(token),
    });
    expect(redeem.status).toBe(200);
    const payload = await redeem.json() as { command: { id: string; type: string; text: string; conversationId: null } };
    expect(payload.command).toMatchObject({ id: command.id, type: "bootstrap-worker", conversationId: null });
    expect(payload.command.text).toContain("Review interfaces");

    const stolen = await request(f.base, "/commands/redeem", {
      method: "POST",
      body: JSON.stringify({ id: command.id, client: "document-b" }),
      headers: auth(token),
    });
    expect(stolen.status).toBe(409);

    const ackBody = { id: command.id, client: "document-a", status: "sent", conversationId: "conversation-worker-123" };
    const ack = await request(f.base, "/commands/ack", { method: "POST", body: JSON.stringify(ackBody), headers: auth(token) });
    expect(ack.status).toBe(200);
    expect(f.completeBrowserCommand).toHaveBeenCalledTimes(1);

    const replay = await request(f.base, "/commands/ack", { method: "POST", body: JSON.stringify(ackBody), headers: auth(token) });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ final: true, committed: true, conversationId: "conversation-worker-123" });
    expect(f.completeBrowserCommand).toHaveBeenCalledTimes(1);

    const changedClient = await request(f.base, "/commands/ack", {
      method: "POST",
      body: JSON.stringify({ ...ackBody, client: "document-b" }),
      headers: auth(token),
    });
    expect(changedClient.status).toBe(409);
  });

  it("fences a worker message to the exact existing conversation", async () => {
    const f = await fixture();
    const command = await f.bridge.enqueueMessage(worker({ conversationId: "conversation-worker-123", state: "sleeping" }), "Check more");
    const token = await pair(f.base);

    const wrong = await request(f.base, "/commands/redeem", {
      method: "POST",
      body: JSON.stringify({ id: command.id, client: "document-a", conversationId: "conversation-other-999" }),
      headers: auth(token),
    });
    expect(wrong.status).toBe(409);

    const right = await request(f.base, "/commands/redeem", {
      method: "POST",
      body: JSON.stringify({ id: command.id, client: "document-a", conversationId: "conversation-worker-123" }),
      headers: auth(token),
    });
    expect(right.status).toBe(200);
    expect(await right.json()).toMatchObject({ command: { type: "message-worker", conversationId: "conversation-worker-123", text: "Check more" } });
  });

  it("bounds the pending command queue", async () => {
    const f = await fixture({ maxCommands: 1 });
    await f.bridge.enqueueBootstrap(worker({ id: "worker-a" }), "");
    await expect(f.bridge.enqueueBootstrap(worker({ id: "worker-b" }), "")).rejects.toMatchObject({ code: "BROWSER_COMMAND_QUEUE_FULL" });
  });

  it("terminally fails an expired command instead of leaving the worker hanging", async () => {
    const f = await fixture({ commandTimeoutMs: 10 });
    const command = await f.bridge.enqueueBootstrap(worker(), "");
    await f.bridge.sweepExpired(Date.now() + 100);
    expect(f.completeBrowserCommand).toHaveBeenCalledWith(command.id, "failed", null, expect.stringContaining("timed out"));
    expect(f.bridge.status()).toMatchObject({ commands: 0, receipts: 1 });
  });

  it("restores pending commands and receipts from durable state", async () => {
    const f = await fixture();
    const command = await f.bridge.enqueueBootstrap(worker(), "");
    const statePath = join(f.directory, "bridge.json");
    await f.bridge.stop();
    running.splice(running.indexOf(f.bridge), 1);

    const authority: BrowserCommandAuthority = { completeBrowserCommand: f.completeBrowserCommand };
    const restored = await BrowserBridge.create({
      correlation: f.correlation,
      authority,
      statePath,
      port: 0,
      portSpan: 1,
      commandTimeoutMs: 90_000,
      maxBodyBytes: 16_384,
      maxCommands: 20,
      maxReceipts: 64,
      openBrowser: async () => undefined,
    });
    const started = await restored.start();
    running.push(restored);
    expect(restored.status().commands).toBe(1);
    const token = await pair(`http://127.0.0.1:${started.port}`);
    const redeem = await request(`http://127.0.0.1:${started.port}`, "/commands/redeem", {
      method: "POST",
      body: JSON.stringify({ id: command.id, client: "restored-document" }),
      headers: auth(token),
    });
    expect(redeem.status).toBe(200);
  });
});

describe("BrowserBridge correlation handshake", () => {
  it("confirms exact request ownership and makes contradiction explicit", async () => {
    const f = await fixture();
    const token = await pair(f.base);
    const correlate = async (conversationId: string) => {
      const response = await request(f.base, "/correlations", {
        method: "POST",
        body: JSON.stringify({ conversationId, requestIds: ["wfr_request_123"] }),
        headers: auth(token),
      });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };

    const first = await correlate("conversation-owner-123");
    expect(first).toMatchObject({ status: 200, body: { complete: true, confirmed: ["wfr_request_123"], conflicts: [] } });
    expect(f.correlation.lookup("wfr_request_123")).toBe("conversation-owner-123");

    const conflict = await correlate("conversation-other-456");
    expect(conflict).toMatchObject({ status: 409, body: { complete: false, confirmed: [], conflicts: ["wfr_request_123"] } });
    expect(f.correlation.lookup("wfr_request_123")).toBeNull();
    expect(f.correlation.isConflicted("wfr_request_123")).toBe(true);
  });
});
