import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { AuditLogger } from "../audit.js";
import { AppError, toErrorMessage } from "../errors.js";
import type { LocalToolGateway } from "../local/gateway.js";

type ToolExtra = { authInfo?: AuthInfo };

export type AgentRequestContext = {
  requestId: string | null;
};

const workerSchema = z.object({
  label: z.string().min(1).max(80),
  task: z.string().min(1).max(12_000),
}).strict();

const agentsInputSchema = z.object({
  action: z.enum(["spawn", "status", "message", "finish"]),
  context: z.string().max(12_000).optional(),
  workers: z.array(workerSchema).min(1).max(2).optional(),
  worker: z.string().min(1).max(128).optional(),
  message: z.string().max(12_000).optional(),
  result: z.string().max(20_000).optional(),
}).strict().superRefine((value, ctx) => {
  const allowedByAction: Record<typeof value.action, Set<string>> = {
    spawn: new Set(["action", "context", "workers"]),
    status: new Set(["action"]),
    message: new Set(["action", "worker", "message"]),
    finish: new Set(["action", "result"]),
  };
  for (const key of ["context", "workers", "worker", "message", "result"] as const) {
    if (value[key] !== undefined && !allowedByAction[value.action].has(key)) {
      ctx.addIssue({ code: "custom", path: [key], message: `${key} is not valid for action ${value.action}` });
    }
  }
  if (value.action === "spawn" && value.workers === undefined) {
    ctx.addIssue({ code: "custom", path: ["workers"], message: "workers is required for spawn" });
  }
  if (value.action === "message" && value.worker === undefined) {
    ctx.addIssue({ code: "custom", path: ["worker"], message: "worker is required for message" });
  }
  if (value.action === "message" && value.message === undefined) {
    ctx.addIssue({ code: "custom", path: ["message"], message: "message is required for message" });
  }
  if (value.action === "finish" && value.result === undefined) {
    ctx.addIssue({ code: "custom", path: ["result"], message: "result is required for finish" });
  }
});

function actorFrom(extra: ToolExtra): { actor?: string; clientId?: string } {
  const subject = extra.authInfo?.extra?.subject;
  return {
    ...(typeof subject === "string" ? { actor: subject } : {}),
    ...(extra.authInfo?.clientId ? { clientId: extra.authInfo.clientId } : {}),
  };
}

function requireScope(extra: ToolExtra, scope: "local:read" | "local:write"): void {
  if (!(extra.authInfo?.scopes ?? []).includes(scope)) {
    throw new AppError("insufficient_scope", `This tool requires OAuth scope ${scope}`, 403, { requiredScope: scope });
  }
}

function successResult(value: unknown) {
  const objectValue = typeof value === "object" && value !== null ? value as Record<string, unknown> : { value };
  const serialized = JSON.stringify(value, null, 2);
  return {
    content: [{ type: "text" as const, text: serialized.length <= 20_000 ? serialized : `Agent result returned in structuredContent (${serialized.length} characters).` }],
    structuredContent: objectValue,
  };
}

function errorResult(error: unknown) {
  const appError = error instanceof AppError ? error : new AppError("internal_error", toErrorMessage(error), 500);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `${appError.code}: ${appError.message}` }],
    structuredContent: {
      error: appError.code,
      message: appError.message,
      ...(appError.details === undefined ? {} : { details: appError.details }),
    },
  };
}

export function registerAgentTools(
  server: McpServer,
  dependencies: {
    gateway: LocalToolGateway;
    audit: AuditLogger;
    requestContext: AgentRequestContext;
  },
): void {
  const { gateway, audit, requestContext } = dependencies;
  server.registerTool(
    "agents",
    {
      title: "Orchestrate local ChatGPT worker conversations",
      description: "Spawn up to two local browser-backed worker conversations, inspect their state/results, message a sleeping worker, or finish the current worker. Caller identity is proven from browser/MCP request correlation; never pass a conversation ID or caller worker ID.",
      inputSchema: agentsInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input, extra) => {
      try {
        requireScope(extra, input.action === "status" ? "local:read" : "local:write");
        const result = await gateway.request("agents.call", {
          requestId: requestContext.requestId,
          input,
        });
        await audit.write({
          ...actorFrom(extra),
          tool: "agents",
          outcome: "success",
          details: { action: input.action },
        });
        return successResult(result);
      } catch (error) {
        const denied = error instanceof AppError && error.status >= 400 && error.status < 500;
        await audit.write({
          ...actorFrom(extra),
          tool: "agents",
          outcome: denied ? "denied" : "error",
          details: {
            action: input.action,
            code: error instanceof AppError ? error.code : "internal_error",
            message: toErrorMessage(error),
          },
        });
        return errorResult(error);
      }
    },
  );
}
