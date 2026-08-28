export type WorkerState = "invited" | "active" | "sleeping" | "failed";

export type AgentWorkerInput = {
  label: string;
  task: string;
};

export type AgentActionInput =
  | { action: "spawn"; context?: string; workers: AgentWorkerInput[] }
  | { action: "status" }
  | { action: "message"; worker: string; message: string }
  | { action: "finish"; result: string };

export type WorkerRecord = {
  id: string;
  label: string;
  task: string;
  conversationId: string | null;
  state: WorkerState;
  latestResult: string | null;
  browserCommandId: string | null;
  browserCommandType: "bootstrap-worker" | "message-worker" | null;
  completedBrowserCommands: string[];
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

export type AgentRunState = {
  primeConversationId: string;
  sharedContext: string;
  workers: WorkerRecord[];
  createdAt: number;
  updatedAt: number;
};

export type AgentBrokerState = {
  version: 1;
  run: AgentRunState | null;
};

export type AgentStatus = {
  primeConversationId: string | null;
  sharedContext: string;
  activeSlots: number;
  maxActiveSlots: number;
  workers: WorkerRecord[];
};

export type BrowserCommandResult = { id: string };
