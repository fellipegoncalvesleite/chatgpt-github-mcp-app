import { AtomicJsonStore } from "./store.js";

export type BrowserCommandType = "bootstrap-worker" | "message-worker";
export type BrowserCommandPhase = "queued" | "leased";

export type DurableBrowserCommand = {
  id: string;
  type: BrowserCommandType;
  workerId: string;
  conversationId: string | null;
  text: string;
  createdAt: number;
  phase: BrowserCommandPhase;
  claimedAt: number | null;
  ownerClientId: string | null;
};

export type BrowserCommandReceipt = {
  id: string;
  ownerClientId: string | null;
  conversationId: string | null;
  status: "sent" | "failed";
  error: string | null;
  committed: boolean;
  completedAt: number;
};

export type BrowserBridgeState = {
  version: 1;
  token: string | null;
  commands: DurableBrowserCommand[];
  receipts: BrowserCommandReceipt[];
};

function emptyState(): BrowserBridgeState {
  return { version: 1, token: null, commands: [], receipts: [] };
}

export class BrowserStateStore {
  private readonly store: AtomicJsonStore<BrowserBridgeState>;

  constructor(path: string) {
    this.store = new AtomicJsonStore<BrowserBridgeState>(path, emptyState);
  }

  async read(): Promise<BrowserBridgeState> {
    const state = await this.store.read();
    if (state.version !== 1 || !Array.isArray(state.commands) || !Array.isArray(state.receipts)) return emptyState();
    return {
      version: 1,
      token: typeof state.token === "string" ? state.token : null,
      commands: state.commands,
      receipts: state.receipts,
    };
  }

  write(state: BrowserBridgeState): Promise<void> {
    return this.store.write(state);
  }
}
