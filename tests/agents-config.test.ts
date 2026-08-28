import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createLocalAgentExecutionRuntime, loadLocalAgentConfig } from "../src/local/agent.js";

const baseEnv = {
  LOCAL_AGENT_GATEWAY_URL: "https://gateway.example.com",
  LOCAL_AGENT_TOKEN: "local-agent-secret",
};

describe("multi-agent Mac runtime configuration", () => {
  it("loads bounded browser-orchestration defaults independently of the public gateway token", () => {
    const config = loadLocalAgentConfig(baseEnv);
    expect(config.agentsIdentityTimeoutMs).toBe(15_000);
    expect(config.browserCommandTimeoutMs).toBe(90_000);
    expect(config.browserBridgePort).toBe(17_831);
    expect(config.browserBridgePortSpan).toBe(5);
    expect(config.browserMaxBodyBytes).toBe(65_536);
    expect(config.browserMaxCommands).toBe(20);
    expect(config.browserMaxReceipts).toBe(64);
    expect(config.agentsStatePath).toContain("github-editor-v3");
    expect(config.browserBridgeStatePath).toContain("github-editor-v3");
  });

  it("accepts explicit state paths and bounded positive overrides", () => {
    const config = loadLocalAgentConfig({
      ...baseEnv,
      LOCAL_AGENT_AGENTS_STATE_PATH: "/tmp/agents-state.json",
      LOCAL_AGENT_BROWSER_STATE_PATH: "/tmp/browser-state.json",
      LOCAL_AGENT_BROWSER_PORT: "18000",
      LOCAL_AGENT_BROWSER_PORT_SPAN: "3",
      LOCAL_AGENT_AGENTS_IDENTITY_TIMEOUT_MS: "2500",
      LOCAL_AGENT_BROWSER_COMMAND_TIMEOUT_MS: "30000",
      LOCAL_AGENT_BROWSER_MAX_BODY_BYTES: "32768",
      LOCAL_AGENT_BROWSER_MAX_COMMANDS: "10",
      LOCAL_AGENT_BROWSER_MAX_RECEIPTS: "20",
    });
    expect(config).toMatchObject({
      agentsStatePath: "/tmp/agents-state.json",
      browserBridgeStatePath: "/tmp/browser-state.json",
      browserBridgePort: 18_000,
      browserBridgePortSpan: 3,
      agentsIdentityTimeoutMs: 2_500,
      browserCommandTimeoutMs: 30_000,
      browserMaxBodyBytes: 32_768,
      browserMaxCommands: 10,
      browserMaxReceipts: 20,
    });
  });

  it("constructs the broker and loopback bridge as one closeable local runtime", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-runtime-"));
    const config = {
      ...loadLocalAgentConfig(baseEnv),
      agentsStatePath: join(directory, "agents.json"),
      browserBridgeStatePath: join(directory, "browser.json"),
      browserBridgePort: 0,
      browserBridgePortSpan: 1,
      agentsIdentityTimeoutMs: 20,
      browserCommandTimeoutMs: 1000,
    };
    const runtime = await createLocalAgentExecutionRuntime(config, {
      openBrowser: async () => undefined,
    });
    try {
      expect(runtime.services.agents).toBeTruthy();
      expect(runtime.browserBridge.address()?.address).toBe("127.0.0.1");
    } finally {
      await runtime.close();
    }
    expect(runtime.browserBridge.address()).toBeNull();
  });
});
