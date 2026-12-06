import type { Config } from "./config.js";
import type { Health, TripReason } from "../types/events.js";
import { type Fingerprint, LoopTracker } from "./loop.js";

export type { Health, TripKind, TripReason } from "../types/events.js";
/** Alias kept short for internal use. */
export type Trip = TripReason;

export interface SessionState {
  /** Value of the session header, or "default". */
  key: string;
  /** Unique per run of a session; a new one starts after the idle timeout. */
  id: string;
  startedAt: number;
  lastSeenAt: number;
  spentUsd: number;
  /** Spend counted against the cap. A reset clears it; spentUsd keeps the total. */
  capSpendUsd: number;
  /** Estimated spend avoided by blocked requests. */
  savedUsd: number;
  turns: number;
  blocked: number;
  lastTurnCostUsd: number;
  trip: Trip | null;
  costLog: { at: number; usd: number }[];
  loop: LoopTracker;
  lastFingerprint: Fingerprint | null;
}

export type Admission =
  | { allowed: true; session: SessionState }
  | { allowed: false; session: SessionState; trip: Trip; newlyTripped: boolean };

const MINUTE_MS = 60_000;

/** Formats dollars, keeping precision for sub-cent amounts. */
export const usd = (n: number) => `$${n !== 0 && Math.abs(n) < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;

/**
 * Per-session circuit breakers. A breaker is checked before each request and
 * stays tripped until it is reset, or until the session idles out.
 */
export class Breakers {
  private readonly sessions = new Map<string, SessionState>();
  private globalTrip: Trip | null = null;

  constructor(
    private readonly cfg: Config["breakers"],
    private readonly idleMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  session(key: string): SessionState {
    const t = this.now();
    const existing = this.sessions.get(key);
    if (existing && t - existing.lastSeenAt <= this.idleMs) return existing;
    const s: SessionState = {
      key, id: `${key}-${t.toString(36)}`, startedAt: t, lastSeenAt: t,
      spentUsd: 0, capSpendUsd: 0, savedUsd: 0, turns: 0, blocked: 0, lastTurnCostUsd: 0,
      trip: null, costLog: [], lastFingerprint: null,
      loop: new LoopTracker(Math.max(this.cfg.loop.windowSize, this.cfg.loop.identicalLoopThreshold)),
    };
    this.sessions.set(key, s);
    return s;
  }

  /** Decides whether a request may go upstream. */
  admit(key: string): Admission {
    const s = this.session(key);
    s.lastSeenAt = this.now();
    let newlyTripped = false;
    if (!this.globalTrip && !s.trip) {
      s.trip = this.evaluate(s);
      newlyTripped = s.trip !== null;
    }
    const trip = this.globalTrip ?? s.trip;
    if (!trip) return { allowed: true, session: s };
    s.blocked++;
    // Estimate: a blocked request would have cost about as much as the last one.
    s.savedUsd += s.lastTurnCostUsd;
    return { allowed: false, session: s, trip, newlyTripped };
  }

  /** Records a finished response. Failed or cut-off responses skip the loop window. */
  record(key: string, costUsd: number, fp: Fingerprint | null, countForLoop: boolean): SessionState {
    const s = this.session(key);
    const t = this.now();
    s.lastSeenAt = t;
    s.turns++;
    if (costUsd > 0) {
      s.spentUsd += costUsd;
      s.capSpendUsd += costUsd;
      s.lastTurnCostUsd = costUsd;
      s.costLog.push({ at: t, usd: costUsd });
    }
    if (countForLoop) {
      s.loop.record(fp?.hash ?? null);
      s.lastFingerprint = fp;
    }
    return s;
  }

  /** Spend in the last 60 seconds. */
  burnRate(s: SessionState): number {
    const cutoff = this.now() - MINUTE_MS;
    while (s.costLog[0] && s.costLog[0].at < cutoff) s.costLog.shift();
    return s.costLog.reduce((sum, c) => sum + c.usd, 0);
  }

  health(s: SessionState): Health {
    if (this.globalTrip || s.trip) return "TRIPPED";
    const { loop, spend } = this.cfg;
    if (spend.enabled) {
      const w = spend.warnAtFraction;
      if (s.capSpendUsd >= w * spend.maxSessionSpendUsd || this.burnRate(s) >= w * spend.maxBurnRatePerMinUsd) return "WARNING";
    }
    if (loop.enabled && s.loop.streak() >= Math.max(2, loop.identicalLoopThreshold - 1)) return "WARNING";
    return "HEALTHY";
  }

  /** Manual kill switch. A null key trips every session. */
  trip(key: string | null, detail: string): Trip {
    const trip: Trip = { kind: "manual", detail, at: this.now() };
    if (key === null) this.globalTrip = trip;
    else this.session(key).trip = trip;
    return trip;
  }

  /** Clears trips, loop history and cap spend. A null key resets everything. */
  reset(key: string | null): void {
    if (key === null) this.globalTrip = null;
    const targets = key === null ? [...this.sessions.values()] : [this.session(key)];
    for (const s of targets) {
      s.trip = null;
      s.capSpendUsd = 0;
      s.costLog = [];
      s.loop.clear();
      s.lastFingerprint = null;
    }
  }

  get global(): Trip | null {
    return this.globalTrip;
  }

  list(): SessionState[] {
    return [...this.sessions.values()];
  }

  private evaluate(s: SessionState): Trip | null {
    const { loop, spend } = this.cfg;
    const at = this.now();
    const streak = s.loop.streak();
    if (loop.enabled && streak >= loop.identicalLoopThreshold) {
      const what = s.lastFingerprint?.kind === "text" ? "identical output" : "identical tool call loop";
      return { kind: "loop", detail: `${what} detected ${streak}x`, at };
    }
    if (!spend.enabled) return null;
    if (s.capSpendUsd >= spend.maxSessionSpendUsd) {
      return { kind: "session_cap", detail: `session spend ${usd(s.capSpendUsd)} reached the ${usd(spend.maxSessionSpendUsd)} cap`, at };
    }
    const rate = this.burnRate(s);
    if (rate >= spend.maxBurnRatePerMinUsd) {
      return { kind: "burn_rate", detail: `spend rate ${usd(rate)}/min passed the ${usd(spend.maxBurnRatePerMinUsd)}/min limit`, at };
    }
    return null;
  }
}
