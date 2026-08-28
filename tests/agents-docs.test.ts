import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

async function text(path: string) {
  return await readFile(path, "utf8");
}

describe("multi-agent operational documentation", () => {
  it("retains the required upstream MIT attribution for adapted browser logic", async () => {
    const notice = await text("THIRD_PARTY_NOTICES.md");
    expect(notice).toContain("Chat On Steroids 2.0.2");
    expect(notice).toContain("9e27c0fafc20bf2c81509844d5f92868678b4168");
    expect(notice).toContain("Copyright (c) 2026 Chat On Steroids contributors");
    expect(notice).toContain("Permission is hereby granted, free of charge");
    expect(notice).toContain("THE SOFTWARE IS PROVIDED \"AS IS\"");
  });

  it("documents unpacked extension setup, exact identity preflight, and manual E2E promotion gate", async () => {
    const readme = await text("README.md");
    expect(readme).toContain("### Multi-agent browser orchestration");
    expect(readme).toContain("chrome://extensions");
    expect(readme).toContain("extension/");
    expect(readme).toContain("x-request-id");
    expect(readme).toContain("metadata.request_id");
    expect(readme).toContain("AGENT_IDENTITY_LOST");
    expect(readme).toContain("service-worker restart");
    expect(readme).toContain("agents.status");
    expect(readme).toContain("Do not promote");
  });

  it("states the bridge security boundary rather than advertising generic browser control", async () => {
    const readme = await text("README.md");
    expect(readme).toContain("127.0.0.1");
    expect(readme).toContain("separate browser bearer token");
    expect(readme).toContain("no generic browser navigation/click/type/JavaScript API");
    expect(readme).toContain("no filesystem, shell, process, or terminal route");
  });

  it("keeps the MV3 extension least-privileged and prepares the Mac state directory at install time", async () => {
    const manifest = JSON.parse(await text("extension/manifest.json")) as { permissions: string[] };
    expect(manifest.permissions).toEqual(["storage"]);
    const installer = await text("scripts/install-local-agent.mjs");
    expect(installer).toContain('.local", "state", "github-editor-v3');
    expect(installer).toContain("mkdirSync(agentStateDirectory, { recursive: true, mode: 0o700 })");
  });
});
