import { type Admission, Breakers, type Trip, usd } from "./breaker.js";
import type { Config } from "./config.js";
import { EventBus, type TurnEvent } from "./events.js";
import { fingerprint } from "./loop.js";
import { costOf, type Pricing } from "./pricing.js";
import type { Store } from "./store.js";
import type { ProviderName, Turn } from "./types.js";

export interface Completion {
  key: string;
  provider: ProviderName;
  requestModel: string;
  turn: Turn;
  status: number;
  latencyMs: number;
  complete: boolean;
}

type Blocked = Extract<Admission, { allowed: false }>;

/** Ties the breakers, pricing, event bus and store together. Knows nothing about HTTP. */
export class Engine {
  readonly breakers: Breakers;
  readonly bus = new EventBus();
  private seq = 0;
  private readonly unpricedWarned = new Set<string>();

  constructor(
    private readonly config: Config,
    private readonly pricing: Pricing,
    private readonly store: Store | null = null,
    private readonly now: () => number = Date.now,
  ) {
    this.breakers = new Breakers(config.breakers, config.sessions.idleTimeoutMinutes * 60_000, now);
  }

  get dashboardUrl(): string {
    return `http://localhost:${this.config.server.dashboardPort}`;
  }

  admit(key: string, provider: ProviderName, model: string): Admission {
    const a = this.breakers.admit(key);
    if (a.allowed) return a;
    const at = this.now();
    if (a.newlyTripped) {
      this.bus.emit({ type: "trip", at, session: a.session.id, trip: a.trip, loop: null });
      this.store?.recordTrip(a.session.id, a.trip);
    }
    this.bus.emit({ type: "blocked", at, id: this.nextId(), session: a.session.id, provider, model, trip: a.trip, savedUsd: a.session.savedUsd });
    return a;
  }

  tripMessage(a: Blocked): string {
    return `[LoopCap] Circuit breaker tripped: ${a.trip.detail} (~${usd(a.session.savedUsd)} saved). ` +
      `Reset it at ${this.dashboardUrl} to continue.`;
  }

  complete(c: Completion): TurnEvent {
    const model = c.turn.model ?? c.requestModel;
    const cost = costOf(this.pricing, model, c.turn.usage);
    const u = c.turn.usage;
    if (!cost.priced && u.inputTokens + u.outputTokens > 0 && !this.unpricedWarned.has(model)) {
      this.unpricedWarned.add(model);
      this.bus.emit({ type: "warning", at: this.now(), message: `No price for model "${model}". Its spend counts as $0 until it is added to pricing.json.` });
    }
    const ok = c.status < 400 && c.complete;
    const fp = ok ? fingerprint(c.turn) : null;
    const s = this.breakers.record(c.key, cost.usd, fp, ok);
    const event: TurnEvent = {
      type: "turn", at: this.now(), id: this.nextId(), session: s.id, provider: c.provider, model,
      status: c.status, complete: c.complete, latencyMs: Math.round(c.latencyMs), usage: u,
      costUsd: cost.usd, priced: cost.priced, fingerprint: fp?.hash ?? null, preview: fp?.preview ?? null,
      streak: ok ? s.loop.streak() : 0, health: this.breakers.health(s), sessionSpentUsd: s.spentUsd,
    };
    this.bus.emit(event);
    this.store?.recordTurn(event);
    return event;
  }

  /** Manual kill switch. A null key trips every session. */
  trip(key: string | null, detail = "tripped manually"): Trip {
    const trip = this.breakers.trip(key, detail);
    const session = key === null ? null : this.breakers.session(key).id;
    this.bus.emit({ type: "trip", at: trip.at, session, trip, loop: null });
    this.store?.recordTrip(session, trip);
    return trip;
  }

  reset(key: string | null): void {
    this.breakers.reset(key);
    this.bus.emit({ type: "reset", at: this.now(), session: key === null ? null : this.breakers.session(key).id });
  }

  private nextId(): string {
    return `${this.now().toString(36)}-${(++this.seq).toString(36)}`;
  }
}
