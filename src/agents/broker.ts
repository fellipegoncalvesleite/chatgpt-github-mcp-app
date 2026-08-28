import { randomUUID } from "node:crypto";
import { LocalExecutionError } from "../local/protocol.js";
import { CorrelationRegistry } from "./correlation.js";
import { AtomicJsonStore } from "./store.js";
import type {
  AgentActionInput,
  AgentBrokerState,
  AgentRunState,
  AgentStatus,
  BrowserCommandResult,
  WorkerRecord,
} from "./types.js";

export interface BrowserCommandSink {
  enqueueBootstrap(worker: WorkerRecord, sharedContext: string): Promise<BrowserCommandResult>;
  enqueueMessage(worker: WorkerRecord, message: string): Promise<BrowserCommandResult>;
}

type MessageResult = {
  worker: string;
  state: "invited";
  browserCommandId: string;
};

type FinishResult = {
  worker: string;
  state: "sleeping";
  result: string;
};

type BrowserCompletionResult = {
  worker: string;
  commandId: string;
  state: WorkerRecord["state"];
  conversationId: string | null;
};

const MAX_ACTIVE_SLOTS = 2;
const MAX_COMPLETED_COMMANDS = 32;

function cloneWorker(worker: WorkerRecord): WorkerRecord {
  return { ...worker, completedBrowserCommands: [...worker.completedBrowserCommands] };
}

function activeSlots(run: AgentRunState | null): number {
  return run?.workers.filter((worker) => worker.state === "invited" || worker.state === "active").length ?? 0;
}

function initialState(): AgentBrokerState {
  return { version: 1, run: null };
}

export class AgentBroker {
  private state: AgentBrokerState;
  private commandSink: BrowserCommandSink;
  private mutationQueue: Promise<void> = Promise.resolve();

  private constructor(
    private readonly correlation: CorrelationRegistry,
    private readonly store: AtomicJsonStore<AgentBrokerState>,
    private readonly identityTimeoutMs: number,
    commandSink: BrowserCommandSink,
    state: AgentBrokerState,
  ) {
    this.commandSink = commandSink;
    this.state = state.version === 1 ? state : initialState();
  }

  static async create(options: {
    correlation: CorrelationRegistry;
    storePath: string;
    identityTimeoutMs: number;
    commandSink: BrowserCommandSink;
  }): Promise<AgentBroker> {
    const store = new AtomicJsonStore<AgentBrokerState>(options.storePath, initialState);
    const state = await store.read();
    return new AgentBroker(options.correlation, store, options.identityTimeoutMs, options.commandSink, state);
  }

  attachCommandSink(commandSink: BrowserCommandSink): void {
    this.commandSink = commandSink;
  }

  handle(requestId: string | null, input: Extract<AgentActionInput, { action: "spawn" }>): Promise<AgentStatus>;
  handle(requestId: string | null, input: Extract<AgentActionInput, { action: "status" }>): Promise<AgentStatus>;
  handle(requestId: string | null, input: Extract<AgentActionInput, { action: "message" }>): Promise<MessageResult>;
  handle(requestId: string | null, input: Extract<AgentActionInput, { action: "finish" }>): Promise<FinishResult>;
  async handle(requestId: string | null, input: AgentActionInput): Promise<AgentStatus | MessageResult | FinishResult> {
    const conversationId = await this.correlation.awaitConversation(requestId, this.identityTimeoutMs);
    if (!conversationId) {
      throw new LocalExecutionError(
        "AGENT_IDENTITY_LOST",
        "The calling ChatGPT conversation could not be proven from the exact request ID; no fallback identity is allowed.",
      );
    }
    return this.serial(async () => {
      switch (input.action) {
        case "spawn": return this.spawn(conversationId, input.context ?? "", input.workers);
        case "status": return this.status(conversationId);
        case "message": return this.message(conversationId, input.worker, input.message);
        case "finish": return this.finish(conversationId, input.result);
      }
    });
  }

  async completeBrowserCommand(
    commandId: string,
    status: "sent" | "failed",
    conversationId: string | null,
    error: string | null = null,
  ): Promise<BrowserCompletionResult> {
    return this.serial(async () => {
      const run = this.state.run;
      const worker = run?.workers.find((candidate) =>
        candidate.browserCommandId === commandId || candidate.completedBrowserCommands.includes(commandId));
      if (!run || !worker) {
        throw new LocalExecutionError("UNKNOWN_BROWSER_COMMAND", `Browser command ${commandId} does not belong to the active agent run.`);
      }
      if (worker.completedBrowserCommands.includes(commandId)) {
        return { worker: worker.id, commandId, state: worker.state, conversationId: worker.conversationId };
      }
      if (worker.browserCommandId !== commandId || worker.browserCommandType === null) {
        throw new LocalExecutionError("UNKNOWN_BROWSER_COMMAND", `Browser command ${commandId} is not pending for this worker.`);
      }

      const commandType = worker.browserCommandType;
      if (status === "failed") {
        worker.state = "failed";
        worker.lastError = error || "Browser delivery failed.";
      } else {
        if (!conversationId) {
          throw new LocalExecutionError("WORKER_CONVERSATION_REQUIRED", "A successful browser command must name the exact worker conversation.");
        }
        const collision = run.workers.find((candidate) => candidate !== worker && candidate.conversationId === conversationId);
        if (collision) {
          throw new LocalExecutionError(
            "WORKER_CONVERSATION_CONFLICT",
            `Conversation ${conversationId} is already bound to ${collision.id}; it cannot impersonate another worker.`,
          );
        }
        if (commandType === "bootstrap-worker") {
          if (worker.conversationId && worker.conversationId !== conversationId) {
            throw new LocalExecutionError("WORKER_CONVERSATION_CONFLICT", "The bootstrap resolved to a different conversation than the worker already owns.");
          }
          worker.conversationId = conversationId;
        } else if (worker.conversationId !== conversationId) {
          throw new LocalExecutionError("WORKER_CONVERSATION_CONFLICT", "A worker message may be delivered only to that worker's exact bound conversation.");
        }
        worker.state = "active";
        worker.lastError = null;
      }

      worker.completedBrowserCommands = [...worker.completedBrowserCommands, commandId].slice(-MAX_COMPLETED_COMMANDS);
      worker.browserCommandId = null;
      worker.browserCommandType = null;
      worker.updatedAt = Date.now();
      run.updatedAt = worker.updatedAt;
      await this.persist();
      return { worker: worker.id, commandId, state: worker.state, conversationId: worker.conversationId };
    });
  }

  snapshot(): AgentStatus {
    const run = this.state.run;
    return {
      primeConversationId: run?.primeConversationId ?? null,
      sharedContext: run?.sharedContext ?? "",
      activeSlots: activeSlots(run),
      maxActiveSlots: MAX_ACTIVE_SLOTS,
      workers: run?.workers.map(cloneWorker) ?? [],
    };
  }

  private async spawn(conversationId: string, context: string, workers: Array<{ label: string; task: string }>): Promise<AgentStatus> {
    if (workers.length < 1 || workers.length > MAX_ACTIVE_SLOTS) {
      throw new LocalExecutionError("INVALID_WORKER_COUNT", "spawn requires one or two workers.");
    }
    if (new Set(workers.map((worker) => worker.label)).size !== workers.length) {
      throw new LocalExecutionError("DUPLICATE_WORKER_LABEL", "Worker labels in one spawn call must be unique.");
    }

    let run = this.state.run;
    if (run) this.requirePrime(run, conversationId);
    if (activeSlots(run) + workers.length > MAX_ACTIVE_SLOTS) {
      throw new LocalExecutionError("AGENT_CAPACITY_REACHED", `At most ${MAX_ACTIVE_SLOTS} workers may be invited or active at once.`);
    }

    const now = Date.now();
    if (!run) {
      run = {
        primeConversationId: conversationId,
        sharedContext: context,
        workers: [],
        createdAt: now,
        updatedAt: now,
      };
      this.state.run = run;
    }

    const existingLabels = new Set(run.workers.map((worker) => worker.label));
    for (const input of workers) {
      if (existingLabels.has(input.label)) {
        throw new LocalExecutionError("DUPLICATE_WORKER_LABEL", `Worker label ${input.label} already belongs to this run.`);
      }
      existingLabels.add(input.label);
    }

    const created: WorkerRecord[] = workers.map((input) => ({
      id: `worker-${randomUUID()}`,
      label: input.label,
      task: input.task,
      conversationId: null,
      state: "invited",
      latestResult: null,
      browserCommandId: null,
      browserCommandType: "bootstrap-worker",
      completedBrowserCommands: [],
      lastError: null,
      createdAt: now,
      updatedAt: now,
    }));
    run.workers.push(...created);
    run.updatedAt = now;
    await this.persist();

    for (const worker of created) {
      try {
        const command = await this.commandSink.enqueueBootstrap(cloneWorker(worker), run.sharedContext);
        worker.browserCommandId = command.id;
        worker.updatedAt = Date.now();
      } catch (error) {
        worker.state = "failed";
        worker.browserCommandType = null;
        worker.lastError = error instanceof Error ? error.message : String(error);
        worker.updatedAt = Date.now();
      }
      run.updatedAt = worker.updatedAt;
      await this.persist();
    }
    return this.snapshot();
  }

  private status(conversationId: string): AgentStatus {
    const run = this.requireRun();
    this.requirePrime(run, conversationId);
    return this.snapshot();
  }

  private async message(conversationId: string, selector: string, message: string): Promise<MessageResult> {
    const run = this.requireRun();
    this.requirePrime(run, conversationId);
    const worker = this.findWorker(run, selector);
    if (worker.state !== "sleeping" || !worker.conversationId) {
      throw new LocalExecutionError("WORKER_NOT_SLEEPING", "Only a sleeping worker with an exact conversation binding can receive a new prime message.");
    }
    if (activeSlots(run) >= MAX_ACTIVE_SLOTS) {
      throw new LocalExecutionError("AGENT_CAPACITY_REACHED", `At most ${MAX_ACTIVE_SLOTS} workers may be invited or active at once.`);
    }

    worker.state = "invited";
    worker.browserCommandType = "message-worker";
    worker.browserCommandId = null;
    worker.lastError = null;
    worker.updatedAt = Date.now();
    run.updatedAt = worker.updatedAt;
    await this.persist();

    try {
      const command = await this.commandSink.enqueueMessage(cloneWorker(worker), message);
      worker.browserCommandId = command.id;
      worker.updatedAt = Date.now();
      run.updatedAt = worker.updatedAt;
      await this.persist();
      return { worker: worker.id, state: "invited", browserCommandId: command.id };
    } catch (error) {
      worker.state = "sleeping";
      worker.browserCommandType = null;
      worker.browserCommandId = null;
      worker.lastError = error instanceof Error ? error.message : String(error);
      worker.updatedAt = Date.now();
      run.updatedAt = worker.updatedAt;
      await this.persist();
      throw new LocalExecutionError("BROWSER_COMMAND_FAILED", `Could not create a browser message command: ${worker.lastError}`);
    }
  }

  private async finish(conversationId: string, result: string): Promise<FinishResult> {
    const run = this.requireRun();
    if (conversationId === run.primeConversationId) {
      throw new LocalExecutionError("WORKER_ACTION_REQUIRED", "agents.finish is worker-only.");
    }
    const worker = run.workers.find((candidate) => candidate.conversationId === conversationId);
    if (!worker) throw new LocalExecutionError("AGENT_ACCESS_DENIED", "This conversation is not a worker in the active agent run.");
    if (worker.state !== "active" && worker.state !== "sleeping") {
      throw new LocalExecutionError("WORKER_NOT_ACTIVE", `Worker ${worker.id} cannot finish from state ${worker.state}.`);
    }
    worker.state = "sleeping";
    worker.latestResult = result;
    worker.lastError = null;
    worker.updatedAt = Date.now();
    run.updatedAt = worker.updatedAt;
    await this.persist();
    return { worker: worker.id, state: "sleeping", result };
  }

  private requireRun(): AgentRunState {
    if (!this.state.run) throw new LocalExecutionError("NO_AGENT_RUN", "No agent run exists for this conversation.");
    return this.state.run;
  }

  private requirePrime(run: AgentRunState, conversationId: string): void {
    if (run.primeConversationId === conversationId) return;
    if (run.workers.some((worker) => worker.conversationId === conversationId)) {
      throw new LocalExecutionError("WORKER_ACTION_FORBIDDEN", "Worker conversations cannot perform prime-only agent actions.");
    }
    throw new LocalExecutionError("AGENT_ACCESS_DENIED", "This conversation does not own the active agent run.");
  }

  private findWorker(run: AgentRunState, selector: string): WorkerRecord {
    const byId = run.workers.find((worker) => worker.id === selector);
    if (byId) return byId;
    const byLabel = run.workers.filter((worker) => worker.label === selector);
    if (byLabel.length === 1) return byLabel[0]!;
    if (byLabel.length > 1) throw new LocalExecutionError("AMBIGUOUS_WORKER", `Worker label ${selector} is ambiguous.`);
    throw new LocalExecutionError("UNKNOWN_WORKER", `No worker named ${selector} belongs to this run.`);
  }

  private persist(): Promise<void> {
    return this.store.write(this.state);
  }

  private serial<T>(operation: () => Promise<T> | T): Promise<T> {
    const run = this.mutationQueue.then(operation, operation);
    this.mutationQueue = run.then(() => undefined, () => undefined);
    return run;
  }
}
