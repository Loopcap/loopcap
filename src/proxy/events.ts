import type { LoopCapEvent } from "../types/events.js";

export type { LoopCapEvent, TurnEvent } from "../types/events.js";

/** In-process pub/sub for the dashboard and terminal ticker, with a short replay buffer. */
export class EventBus {
  private readonly subscribers = new Set<(e: LoopCapEvent) => void>();
  private readonly recent: LoopCapEvent[] = [];

  constructor(private readonly keep = 200) {}

  emit(e: LoopCapEvent): void {
    this.recent.push(e);
    if (this.recent.length > this.keep) this.recent.shift();
    for (const fn of this.subscribers) {
      try {
        fn(e);
      } catch {
        // A failing subscriber must never break the proxy.
      }
    }
  }

  subscribe(fn: (e: LoopCapEvent) => void): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  history(): readonly LoopCapEvent[] {
    return this.recent;
  }
}
