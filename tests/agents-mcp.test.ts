import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { describe, expect, it, vi } from "vitest";
import { AuditLogger } from "../src/audit.js";
import type { LocalToolGateway } from "../src/local/gateway.js";
import { createGitHubMcpServer } from "../src/mcp.js";
import { fakeGitHubService, testConfig } from "./helpers.js";

async function clientFor(scopes: string[], requestId: string | null) {
  const directory = await mkdtemp(join(tmpdir(), "agents-mcp-"));
  const config = testConfig({ auditLogPath: join(directory, "audit.jsonl") });
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => ({ method, params }));
  const gateway: LocalToolGateway = {
    status() {
      return { configured: true, connected: true, agentId: "mac", lastSeenAt: new Date().toISOString(), queuedRequests: 0, pendingRequests: 0 };
    },
    request,
  };
  const server = createGitHubMcpServer({
    config,
    github: fakeGitHubService(),
    audit: new AuditLogger(config.auditLogPath),
    localGateway: gateway,
    requestContext: { requestId },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  const authInfo: AuthInfo = {
    token: "token",
    clientId: "client",
    scopes,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    resource: new URL("http://localhost:3000/mcp"),
    extra: { subject: "test-user" },
  };
  clientTransport.send = (message, options) => send(message, { ...options, authInfo });
  await server.connect(serverTransport as never);
  const client = new Client({ name: "agents-test", version: "1" });
  await client.connect(clientTransport as never);
  return { client, server, request };
}

describe("agents MCP tool", () => {
  it("registers exactly one agent surface without caller conversation or finish worker credentials", async () => {
    const { client, server } = await clientFor(["local:read", "local:write"], "wfr_request");
    const tools = (await client.listTools()).tools;
    const agentTools = tools.filter((tool) => tool.name === "agents" || tool.name.startsWith("agents_"));
    expect(agentTools.map((tool) => tool.name)).toEqual(["agents"]);
    const schema = JSON.stringify(agentTools[0]?.inputSchema ?? {});
    expect(schema).toContain("spawn");
    expect(schema).toContain("status");
    expect(schema).toContain("message");
    expect(schema).toContain("finish");
    expect(schema).not.toContain("conversationId");
    expect(schema).not.toContain("workerId");
    await client.close();
    await server.close();
  });

  it("uses local:read for status and forwards the immutable request id", async () => {
    const { client, server, request } = await clientFor(["local:read"], "wfr_request_123");
    const result = await client.callTool({ name: "agents", arguments: { action: "status" } });
    expect(result.isError).not.toBe(true);
    expect(request).toHaveBeenCalledWith("agents.call", {
      requestId: "wfr_request_123",
      input: { action: "status" },
    });
    await client.close();
    await server.close();
  });

  it("requires local:write for spawn, message, and finish", async () => {
    const { client, server, request } = await clientFor(["local:read"], "wfr_request_123");
    for (const arguments_ of [
      { action: "spawn", workers: [{ label: "one", task: "task" }] },
      { action: "message", worker: "one", message: "more" },
      { action: "finish", result: "done" },
    ]) {
      const result = await client.callTool({ name: "agents", arguments: arguments_ });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.structuredContent)).toContain("local:write");
    }
    expect(request).not.toHaveBeenCalledWith("agents.call", expect.anything());
    await client.close();
    await server.close();
  });

  it("forwards missing HTTP identity as null rather than inventing caller authority", async () => {
    const { client, server, request } = await clientFor(["local:read"], null);
    const result = await client.callTool({ name: "agents", arguments: { action: "status" } });
    expect(result.isError).not.toBe(true);
    expect(request).toHaveBeenCalledWith("agents.call", { requestId: null, input: { action: "status" } });
    await client.close();
    await server.close();
  });

  it("rejects authority-bearing workerId or conversationId fields at the model schema", async () => {
    const { client, server, request } = await clientFor(["local:write"], "wfr_request");
    const finish = await client.callTool({
      name: "agents",
      arguments: { action: "finish", workerId: "forged-worker", result: "done" },
    });
    const message = await client.callTool({
      name: "agents",
      arguments: { action: "message", worker: "target", message: "hello", conversationId: "forged-chat" },
    });
    expect(finish.isError).toBe(true);
    expect(message.isError).toBe(true);
    expect(request).not.toHaveBeenCalledWith("agents.call", expect.anything());
    await client.close();
    await server.close();
  });
});
