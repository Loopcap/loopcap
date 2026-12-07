import { type Admission, Breakers, type Nudge, type Trip, usd } from "./breaker.js";
import type { Config } from "./config.js";
import { EventBus, type TurnEvent } from "./events.js";
import { fingerprint } from "./loop.js";
import { costOf, type Pricing } from "./pricing.js";
import type { Store } from "./store.js";
import type { CircuitState, DashboardSnapshot, LoopDiff } from "../types/events.js";
import type { ProviderName, Turn } from "./types.js";

export interface Completion {
  key: string;
  provider: ProviderName;
  requestModel: string;
  turn: Turn;
  status: number;
  latencyMs: number;
  complete: boolean;
  /** Loop-detection thread; see threadKey in server.ts. */
  thread?: string;
}

interface RecentTurn {
  id: string;
  at: number;
  thread: string;
  hash: string | null;
  preview: string;
}

/** Engine-side bookkeeping for one session run. */
interface SessionLog {
  turns: RecentTurn[];
  tokens: { at: number; n: number }[];
}

const MINUTE_MS = 60_000;

type Blocked = Extract<Admission, { allowed: false }>;

/** Ties the breakers, pricing, event bus and store together. Knows nothing about HTTP. */
export class Engine {
  readonly breakers: Breakers;
  readonly bus = new EventBus();
  private seq = 0;
  private readonly unpricedWarned = new Set<string>();
  private readonly logs = new Map<string, SessionLog>();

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

  admit(key: string, provider: ProviderName, model: string, thread = ""): Admission {
    const a = this.breakers.admit(key, thread);
    if (a.allowed) return a;
    const at = this.now();
    if (a.newlyTripped) {
      const loop = a.trip.kind === "loop" ? this.loopDiff(a.session.id, thread, this.breakers.thread(a.session, thread).loop.streak()) : null;
      this.bus.emit({ type: "trip", at, session: a.session.id, trip: a.trip, loop });
      this.store?.recordTrip(a.session.id, a.trip);
    }
    this.bus.emit({ type: "blocked", at, id: this.nextId(), session: a.session.id, provider, model, trip: a.trip, savedUsd: a.session.savedUsd });
    return a;
  }

  /** The loop warning LoopCap adds to the agent's next request. */
  nudgeText(n: Nudge): string {
    const call = n.preview.length > 300 ? `${n.preview.slice(0, 299)}…` : n.preview;
    const what = n.kind === "tools" ? `made the identical tool call ${call}` : "returned the identical response";
    const left = n.stopAfter === null ? 0 : n.stopAfter - n.streak;
    const consequence = n.stopAfter === null
      ? ""
      : ` If you repeat it ${left === 1 ? "once more" : `${left} more times`}, LoopCap will stop this session until the user resets it.`;
    return `[LoopCap] Loop warning: your last ${n.streak} responses ${what}. Repeating it is unlikely to change the result. ` +
      `Try a different approach, or stop and tell the user what is blocking you.${consequence}`;
  }

  /** Records that a nudge was added to a request that is about to go upstream. */
  nudged(a: Extract<Admission, { allowed: true }>, n: Nudge, provider: ProviderName, model: string): void {
    a.session.nudges++;
    this.bus.emit({ type: "nudge", at: this.now(), id: this.nextId(), session: a.session.id, provider, model, streak: n.streak, preview: n.preview, stopAfter: n.stopAfter });
  }

  tripMessage(a: Blocked): string {
    if (a.trip.kind === "team_budget") {
      return `[LoopCap] Blocked by your team's policy: ${a.trip.detail}. Ask your LoopCap Teams admin to raise the budget.`;
    }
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
    const thread = c.thread ?? "";
    const fp = ok ? fingerprint(c.turn, this.config.breakers.loop.ignoreArgKeys) : null;
    const s = this.breakers.record(c.key, cost.usd, fp, ok, thread);
    const event: TurnEvent = {
      type: "turn", at: this.now(), id: this.nextId(), session: s.id, provider: c.provider, model,
      status: c.status, complete: c.complete, latencyMs: Math.round(c.latencyMs), usage: u,
      costUsd: cost.usd, priced: cost.priced, fingerprint: fp?.hash ?? null, preview: fp?.preview ?? null,
      streak: ok ? this.breakers.thread(s, thread).loop.streak() : 0, health: this.breakers.health(s), sessionSpentUsd: s.spentUsd,
    };
    const log = this.log(s.id);
    const tokens = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWrite5mTokens + u.cacheWrite1hTokens;
    if (tokens > 0) log.tokens.push({ at: this.now(), n: tokens });
    if (ok) {
      log.turns.push({ id: event.id, at: event.at, thread, hash: fp?.hash ?? null, preview: fp?.preview ?? "" });
      // Several threads share this log, so keep enough for the busiest one.
      const keep = 4 * (this.config.breakers.loop.identicalLoopThreshold + this.config.breakers.loop.windowSize);
      if (log.turns.length > keep) log.turns.splice(0, log.turns.length - keep);
    }
    this.bus.emit(event);
    this.store?.recordTurn(event);
    return event;
  }

  /** Everything the dashboard needs to draw itself. */
  snapshot(): DashboardSnapshot {
    const now = this.now();
    const { loop, spend } = this.config.breakers;
    const sessions: CircuitState[] = this.breakers.list().map((s) => {
      const log = this.log(s.id);
      while (log.tokens[0] && log.tokens[0].at < now - MINUTE_MS) log.tokens.shift();
      return {
        key: s.key, id: s.id, health: this.breakers.health(s), trip: s.trip, startedAt: s.startedAt,
        lastSeenAt: s.lastSeenAt, spentUsd: s.spentUsd, capSpendUsd: s.capSpendUsd, savedUsd: s.savedUsd,
        burnRateUsdPerMin: this.breakers.burnRate(s),
        tokensPerSec: log.tokens.reduce((sum, t) => sum + t.n, 0) / 60,
        turns: s.turns, blocked: s.blocked, nudges: s.nudges, streak: this.breakers.streak(s),
      };
    });
    return {
      at: now,
      limits: {
        maxSessionSpendUsd: spend.maxSessionSpendUsd, maxBurnRatePerMinUsd: spend.maxBurnRatePerMinUsd,
        identicalLoopThreshold: loop.identicalLoopThreshold, loopMode: loop.mode, stopAfter: this.breakers.loopStopAt,
        warnAtFraction: spend.warnAtFraction,
      },
      globalTrip: this.breakers.global,
      sessions,
      recent: [...this.bus.history()],
    };
  }

  private log(sessionId: string): SessionLog {
    let l = this.logs.get(sessionId);
    if (!l) this.logs.set(sessionId, (l = { turns: [], tokens: [] }));
    return l;
  }

  private loopDiff(sessionId: string, thread: string, streak: number): LoopDiff | null {
    const turns = this.log(sessionId).turns.filter((t) => t.thread === thread);
    const run = turns.slice(Math.max(0, turns.length - streak));
    const first = run[0];
    if (!first?.hash) return null;
    const before = turns.at(-run.length - 1) ?? null;
    const view = (t: RecentTurn) => ({ id: t.id, at: t.at, preview: t.preview });
    return { fingerprint: first.hash, repeats: run.length, turns: run.map(view), before: before ? view(before) : null };
  }

  /** Manual kill switch. A null key trips every session. */
  trip(key: string | null, detail = "tripped manually", kind: Trip["kind"] = "manual"): Trip {
    const trip = this.breakers.trip(key, detail, kind);
    const session = key === null ? null : this.breakers.session(key).id;
    this.bus.emit({ type: "trip", at: trip.at, session, trip, loop: null });
    this.store?.recordTrip(session, trip);
    return trip;
  }

  /** Lifts an all-sessions trip set by team policy, without resetting sessions. */
  clearGlobalTrip(): void {
    if (!this.breakers.global) return;
    this.breakers.clearGlobal();
    this.bus.emit({ type: "reset", at: this.now(), session: null });
  }

  reset(key: string | null): void {
    this.breakers.reset(key);
    for (const s of key === null ? this.breakers.list() : [this.breakers.session(key)]) this.log(s.id).turns = [];
    this.bus.emit({ type: "reset", at: this.now(), session: key === null ? null : this.breakers.session(key).id });
  }

  private nextId(): string {
    return `${this.now().toString(36)}-${(++this.seq).toString(36)}`;
  }
}
