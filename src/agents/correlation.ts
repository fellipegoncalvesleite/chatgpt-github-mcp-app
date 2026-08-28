type HeldCorrelation = {
  conversationId: string | null;
  conflicted: boolean;
};

export type CorrelationObservation = "stored" | "same" | "conflict";

export class CorrelationRegistry {
  private readonly byRequest = new Map<string, HeldCorrelation>();
  private readonly waiters = new Map<string, Set<() => void>>();

  observe(requestId: string, conversationId: string): CorrelationObservation {
    const previous = this.byRequest.get(requestId);
    if (!previous) {
      this.byRequest.set(requestId, { conversationId, conflicted: false });
      this.wake(requestId);
      return "stored";
    }
    if (previous.conflicted || previous.conversationId === null) {
      previous.conversationId = null;
      previous.conflicted = true;
      this.wake(requestId);
      return "conflict";
    }
    if (previous.conversationId === conversationId) return "same";
    previous.conversationId = null;
    previous.conflicted = true;
    this.wake(requestId);
    return "conflict";
  }

  lookup(requestId: string | null | undefined): string | null {
    if (!requestId) return null;
    const held = this.byRequest.get(requestId);
    return held && !held.conflicted ? held.conversationId : null;
  }

  isConflicted(requestId: string): boolean {
    return this.byRequest.get(requestId)?.conflicted === true;
  }

  async awaitConversation(requestId: string | null | undefined, timeoutMs: number): Promise<string | null> {
    if (!requestId) return null;
    const immediate = this.lookup(requestId);
    if (immediate || this.isConflicted(requestId) || timeoutMs <= 0) return immediate;

    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve) => {
      const waiter = () => resolve();
      const set = this.waiters.get(requestId) ?? new Set<() => void>();
      set.add(waiter);
      this.waiters.set(requestId, set);
      timer = setTimeout(() => {
        set.delete(waiter);
        if (set.size === 0) this.waiters.delete(requestId);
        resolve();
      }, timeoutMs);
      timer.unref?.();
    });
    if (timer) clearTimeout(timer);
    return this.lookup(requestId);
  }

  private wake(requestId: string): void {
    const set = this.waiters.get(requestId);
    if (!set) return;
    this.waiters.delete(requestId);
    for (const resolve of set) resolve();
  }
}
