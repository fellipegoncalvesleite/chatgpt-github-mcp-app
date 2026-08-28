import { spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { LocalExecutionError } from "../local/protocol.js";
import { buildWorkerBootstrap } from "./bootstrap.js";
import type { BrowserCommandSink } from "./broker.js";
import { BrowserStateStore, type BrowserBridgeState, type BrowserCommandReceipt, type DurableBrowserCommand } from "./browser-store.js";
import { CorrelationRegistry } from "./correlation.js";
import type { BrowserCommandResult, WorkerRecord } from "./types.js";

export interface BrowserCommandAuthority {
  completeBrowserCommand(
    commandId: string,
    status: "sent" | "failed",
    conversationId: string | null,
    error?: string | null,
  ): Promise<unknown>;
}

type BrowserBridgeOptions = {
  correlation: CorrelationRegistry;
  authority: BrowserCommandAuthority;
  statePath: string;
  port: number;
  portSpan: number;
  commandTimeoutMs: number;
  maxBodyBytes: number;
  maxCommands: number;
  maxReceipts: number;
  openBrowser?: (url: string) => Promise<void>;
};

const PROTOCOL = 1;
const APP_ID = "github-editor-v3-agent-bridge";
const CONVERSATION_ID = /^[A-Za-z0-9_-]{8,200}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,100}$/;
const CLIENT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;

function defaultOpenBrowser(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/open", ["-g", "-a", "Google Chrome", url], {
      detached: false,
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`open exited with ${code ?? "unknown"}`)));
  });
}

function browserCommandUrl(command: DurableBrowserCommand): string {
  const marker = `gev3_agent=${encodeURIComponent(command.id)}`;
  const base = command.conversationId
    ? `https://chatgpt.com/c/${encodeURIComponent(command.conversationId)}`
    : "https://chatgpt.com/";
  return `${base}?${marker}#${marker}`;
}

function headerString(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value.length === 1 ? value[0] ?? null : null;
  return typeof value === "string" ? value : null;
}

function validOrigin(req: IncomingMessage): string | null {
  const origin = headerString(req.headers.origin);
  return origin && EXTENSION_ORIGIN.test(origin) ? origin : null;
}

function writeJson(res: ServerResponse, status: number, value: unknown, origin: string | null): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...(origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {}),
  });
  res.end(body);
}

function tokenMatches(expected: string | null, authorization: string | null): boolean {
  if (!expected || !authorization?.startsWith("Bearer ")) return false;
  const provided = authorization.slice("Bearer ".length);
  const left = Buffer.from(expected);
  const right = Buffer.from(provided);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class BrowserBridge implements BrowserCommandSink {
  private readonly store: BrowserStateStore;
  private readonly openBrowser: (url: string) => Promise<void>;
  private state: BrowserBridgeState;
  private server: http.Server | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private mutationQueue: Promise<void> = Promise.resolve();

  private constructor(private readonly options: BrowserBridgeOptions, state: BrowserBridgeState) {
    this.store = new BrowserStateStore(options.statePath);
    this.openBrowser = options.openBrowser ?? defaultOpenBrowser;
    this.state = state;
  }

  static async create(options: BrowserBridgeOptions): Promise<BrowserBridge> {
    const store = new BrowserStateStore(options.statePath);
    const state = await store.read();
    return new BrowserBridge(options, state);
  }

  async start(): Promise<{ port: number }> {
    if (this.server) {
      const address = this.address();
      if (address) return { port: address.port };
    }
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch((error) => {
        if (res.headersSent) {
          res.end();
          return;
        }
        const origin = validOrigin(req);
        if (error instanceof LocalExecutionError && error.code === "BODY_TOO_LARGE") {
          writeJson(res, 413, { error: "body_too_large" }, origin);
          return;
        }
        if (error instanceof LocalExecutionError && error.code === "BAD_JSON") {
          writeJson(res, 400, { error: "bad_json" }, origin);
          return;
        }
        writeJson(res, 500, { error: "internal_error", message: error instanceof Error ? error.message : String(error) }, origin);
      });
    });
    server.headersTimeout = 15_000;
    server.requestTimeout = 30_000;

    const attempts = this.options.port === 0 ? [0] : Array.from({ length: Math.max(1, this.options.portSpan) }, (_, index) => this.options.port + index);
    let bound = false;
    for (const port of attempts) {
      bound = await new Promise<boolean>((resolve) => {
        const onError = () => resolve(false);
        server.once("error", onError);
        server.listen(port, "127.0.0.1", () => {
          server.removeListener("error", onError);
          resolve(true);
        });
      });
      if (bound) break;
    }
    if (!bound) throw new LocalExecutionError("BROWSER_BRIDGE_BIND_FAILED", "No configured loopback browser-bridge port could be bound.");
    this.server = server;
    await this.sweepExpired(Date.now());
    this.sweepTimer = setInterval(() => void this.sweepExpired(Date.now()).catch(() => undefined), Math.min(5_000, Math.max(250, this.options.commandTimeoutMs / 4)));
    this.sweepTimer.unref?.();
    const address = this.address();
    if (!address) throw new LocalExecutionError("BROWSER_BRIDGE_BIND_FAILED", "Browser bridge did not expose a TCP address.");
    return { port: address.port };
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    const server = this.server;
    this.server = null;
    if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  address(): AddressInfo | null {
    const address = this.server?.address();
    return typeof address === "object" && address ? address : null;
  }

  status(): { commands: number; receipts: number; paired: boolean; port: number | null } {
    return {
      commands: this.state.commands.length,
      receipts: this.state.receipts.length,
      paired: this.state.token !== null,
      port: this.address()?.port ?? null,
    };
  }

  async enqueueBootstrap(worker: WorkerRecord, sharedContext: string): Promise<BrowserCommandResult> {
    return this.enqueue({
      type: "bootstrap-worker",
      workerId: worker.id,
      conversationId: null,
      text: buildWorkerBootstrap(worker, sharedContext),
    });
  }

  async enqueueMessage(worker: WorkerRecord, message: string): Promise<BrowserCommandResult> {
    if (!worker.conversationId) throw new LocalExecutionError("WORKER_CONVERSATION_REQUIRED", "A message command requires an exact worker conversation.");
    return this.enqueue({
      type: "message-worker",
      workerId: worker.id,
      conversationId: worker.conversationId,
      text: message,
    });
  }

  async sweepExpired(now: number): Promise<void> {
    await this.serial(async () => {
      const expired = this.state.commands.filter((command) => now - command.createdAt >= this.options.commandTimeoutMs);
      for (const command of expired) {
        const message = `Browser command ${command.id} timed out before a terminal ACK was committed.`;
        try {
          await this.options.authority.completeBrowserCommand(command.id, "failed", null, message);
        } catch {
          continue;
        }
        const receipt: BrowserCommandReceipt = {
          id: command.id,
          ownerClientId: command.ownerClientId,
          conversationId: null,
          status: "failed",
          error: message,
          committed: true,
          completedAt: now,
        };
        this.finalizeInMemory(command.id, receipt);
        await this.persist();
      }
    });
  }

  private async enqueue(input: Pick<DurableBrowserCommand, "type" | "workerId" | "conversationId" | "text">): Promise<BrowserCommandResult> {
    return this.serial(async () => {
      if (this.state.commands.length >= this.options.maxCommands) {
        throw new LocalExecutionError("BROWSER_COMMAND_QUEUE_FULL", `At most ${this.options.maxCommands} browser commands may be pending.`);
      }
      const command: DurableBrowserCommand = {
        id: randomUUID(),
        ...input,
        createdAt: Date.now(),
        phase: "queued",
        claimedAt: null,
        ownerClientId: null,
      };
      this.state.commands.push(command);
      await this.persist();
      try {
        await this.openBrowser(browserCommandUrl(command));
      } catch (error) {
        this.state.commands = this.state.commands.filter((candidate) => candidate.id !== command.id);
        await this.persist();
        throw new LocalExecutionError("BROWSER_OPEN_FAILED", `Could not open the ChatGPT command URL: ${error instanceof Error ? error.message : String(error)}`);
      }
      return { id: command.id };
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = validOrigin(req);
    if (!origin) {
      writeJson(res, 403, { error: "forbidden_origin" }, null);
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": origin,
        "access-control-allow-headers": "authorization, content-type",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-private-network": "true",
        "access-control-max-age": "600",
        vary: "Origin",
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/hello" && req.method === "GET") {
      writeJson(res, 200, { app: APP_ID, protocol: PROTOCOL, paired: this.state.token !== null }, origin);
      return;
    }

    if (url.pathname === "/pair" && req.method === "POST") {
      await this.readJson(req).catch((error) => {
        throw error;
      });
      await this.serial(async () => {
        this.state.token = randomBytes(32).toString("base64url");
        await this.persist();
      });
      writeJson(res, 200, { token: this.state.token, protocol: PROTOCOL }, origin);
      return;
    }

    const authorization = headerString(req.headers.authorization);
    if (!tokenMatches(this.state.token, authorization)) {
      writeJson(res, 401, { error: "unauthorised" }, origin);
      return;
    }

    if (url.pathname === "/correlations" && req.method === "POST") {
      const body = await this.readJson(req);
      await this.handleCorrelations(body, res, origin);
      return;
    }
    if (url.pathname === "/commands/redeem" && req.method === "POST") {
      const body = await this.readJson(req);
      await this.handleRedeem(body, res, origin);
      return;
    }
    if (url.pathname === "/commands/ack" && req.method === "POST") {
      const body = await this.readJson(req);
      await this.handleAck(body, res, origin);
      return;
    }
    writeJson(res, 404, { error: "not_found" }, origin);
  }

  private async handleCorrelations(body: Record<string, unknown>, res: ServerResponse, origin: string): Promise<void> {
    const conversationId = typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) ? body.conversationId : null;
    const requestIds = Array.isArray(body.requestIds)
      ? [...new Set(body.requestIds.filter((value): value is string => typeof value === "string" && REQUEST_ID.test(value)))].slice(0, 64)
      : [];
    if (!conversationId || requestIds.length === 0) {
      writeJson(res, 400, { error: "bad_correlation_evidence" }, origin);
      return;
    }

    const confirmed: string[] = [];
    const conflicts: string[] = [];
    for (const requestId of requestIds) {
      const result = this.options.correlation.observe(requestId, conversationId);
      if (result === "conflict") conflicts.push(requestId);
      else confirmed.push(requestId);
    }
    const complete = conflicts.length === 0 && confirmed.length === requestIds.length;
    writeJson(res, complete ? 200 : 409, { conversationId, requestIds, confirmed, conflicts, complete }, origin);
  }

  private async handleRedeem(body: Record<string, unknown>, res: ServerResponse, origin: string): Promise<void> {
    const id = typeof body.id === "string" ? body.id : "";
    const client = typeof body.client === "string" && CLIENT_ID.test(body.client) ? body.client : null;
    const reportedConversation = body.conversationId === undefined
      ? null
      : typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) ? body.conversationId : "invalid";
    if (!id || !client || reportedConversation === "invalid") {
      writeJson(res, 400, { error: "bad_command_claim" }, origin);
      return;
    }

    await this.serial(async () => {
      const command = this.state.commands.find((candidate) => candidate.id === id);
      if (!command) {
        writeJson(res, 404, { error: "no_such_command" }, origin);
        return;
      }
      if (command.type === "bootstrap-worker" && reportedConversation !== null) {
        writeJson(res, 409, { error: "command_wrong_conversation" }, origin);
        return;
      }
      if (command.type === "message-worker" && reportedConversation !== command.conversationId) {
        writeJson(res, 409, { error: "command_wrong_conversation" }, origin);
        return;
      }
      if (command.ownerClientId && command.ownerClientId !== client) {
        writeJson(res, 409, { error: "command_taken" }, origin);
        return;
      }
      command.ownerClientId = client;
      command.phase = "leased";
      command.claimedAt = Date.now();
      await this.persist();
      writeJson(res, 200, {
        command: {
          id: command.id,
          type: command.type,
          text: command.text,
          conversationId: command.conversationId,
        },
      }, origin);
    });
  }

  private async handleAck(body: Record<string, unknown>, res: ServerResponse, origin: string): Promise<void> {
    const id = typeof body.id === "string" ? body.id : "";
    const client = typeof body.client === "string" && CLIENT_ID.test(body.client) ? body.client : null;
    const status = body.status === "failed" ? "failed" : body.status === "sent" ? "sent" : null;
    const conversationId = body.conversationId === undefined || body.conversationId === null
      ? null
      : typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) ? body.conversationId : "invalid";
    const error = typeof body.error === "string" ? body.error.slice(0, 500) : null;
    if (!id || !client || !status || conversationId === "invalid") {
      writeJson(res, 400, { error: "bad_command_ack" }, origin);
      return;
    }

    await this.serial(async () => {
      const receipt = this.state.receipts.find((candidate) => candidate.id === id);
      if (receipt) {
        if (receipt.ownerClientId !== client || receipt.conversationId !== conversationId || receipt.status !== status) {
          writeJson(res, 409, { error: "receipt_identity_changed" }, origin);
          return;
        }
        writeJson(res, 200, { final: true, ...receipt }, origin);
        return;
      }

      const command = this.state.commands.find((candidate) => candidate.id === id);
      if (!command) {
        writeJson(res, 404, { error: "no_such_command" }, origin);
        return;
      }
      if (command.phase !== "leased" || command.ownerClientId !== client) {
        writeJson(res, 409, { error: "command_owner_changed" }, origin);
        return;
      }
      if (status === "sent") {
        if (!conversationId) {
          writeJson(res, 400, { error: "conversation_required" }, origin);
          return;
        }
        if (command.type === "message-worker" && command.conversationId !== conversationId) {
          writeJson(res, 409, { error: "command_wrong_conversation" }, origin);
          return;
        }
      }

      try {
        await this.options.authority.completeBrowserCommand(command.id, status, status === "sent" ? conversationId : null, error);
      } catch (authorityError) {
        writeJson(res, 503, { error: "broker_commit_failed", message: authorityError instanceof Error ? authorityError.message : String(authorityError) }, origin);
        return;
      }

      const finalReceipt: BrowserCommandReceipt = {
        id: command.id,
        ownerClientId: client,
        conversationId: status === "sent" ? conversationId : null,
        status,
        error,
        committed: true,
        completedAt: Date.now(),
      };
      this.finalizeInMemory(command.id, finalReceipt);
      await this.persist();
      writeJson(res, 200, { final: true, ...finalReceipt }, origin);
    });
  }

  private finalizeInMemory(commandId: string, receipt: BrowserCommandReceipt): void {
    this.state.commands = this.state.commands.filter((command) => command.id !== commandId);
    this.state.receipts = [...this.state.receipts.filter((candidate) => candidate.id !== commandId), receipt].slice(-this.options.maxReceipts);
  }

  private persist(): Promise<void> {
    return this.store.write(this.state);
  }

  private readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const declared = Number(headerString(req.headers["content-length"]) ?? 0);
      if (Number.isFinite(declared) && declared > this.options.maxBodyBytes) {
        req.resume();
        reject(new LocalExecutionError("BODY_TOO_LARGE", "Browser bridge request body is too large."));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > this.options.maxBodyBytes) {
          reject(new LocalExecutionError("BODY_TOO_LARGE", "Browser bridge request body is too large."));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.once("end", () => {
        if (size > this.options.maxBodyBytes) return;
        try {
          const text = Buffer.concat(chunks).toString("utf8").trim();
          const parsed = text ? JSON.parse(text) as unknown : {};
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("body must be an object");
          resolve(parsed as Record<string, unknown>);
        } catch {
          reject(new LocalExecutionError("BAD_JSON", "Browser bridge request body is not valid JSON."));
        }
      });
      req.once("error", reject);
    });
  }

  private serial<T>(operation: () => Promise<T> | T): Promise<T> {
    const run = this.mutationQueue.then(operation, operation);
    this.mutationQueue = run.then(() => undefined, () => undefined);
    return run;
  }
}
