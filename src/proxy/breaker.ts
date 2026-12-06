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
  nudges: number;
  lastTurnCostUsd: number;
  trip: Trip | null;
  costLog: { at: number; usd: number }[];
  /** Loop history per thread (see threadKey in server.ts), so side requests can't break a streak. */
  threads: Map<string, ThreadState>;
}

export interface ThreadState {
  loop: LoopTracker;
  last: Fingerprint | null;
}

/** A loop warning to add to the request before it goes upstream. */
export interface Nudge {
  streak: number;
  kind: "tools" | "text";
  preview: string;
  /** Identical calls at which the loop will be blocked; null if it never will be. */
  stopAfter: number | null;
}

export type Admission =
  | { allowed: true; session: SessionState; nudge: Nudge | null }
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
      spentUsd: 0, capSpendUsd: 0, savedUsd: 0, turns: 0, blocked: 0, nudges: 0, lastTurnCostUsd: 0,
      trip: null, costLog: [], threads: new Map(),
    };
    this.sessions.set(key, s);
    return s;
  }

  /** Decides whether a request may go upstream. */
  admit(key: string, thread = ""): Admission {
    const s = this.session(key);
    s.lastSeenAt = this.now();
    let newlyTripped = false;
    if (!this.globalTrip && !s.trip) {
      s.trip = this.evaluate(s, thread);
      newlyTripped = s.trip !== null;
    }
    const trip = this.globalTrip ?? s.trip;
    if (!trip) return { allowed: true, session: s, nudge: this.nudgeFor(s, thread) };
    s.blocked++;
    // Estimate: a blocked request would have cost about as much as the last one.
    s.savedUsd += s.lastTurnCostUsd;
    return { allowed: false, session: s, trip, newlyTripped };
  }

  /** Records a finished response. Failed or cut-off responses skip the loop window. */
  record(key: string, costUsd: number, fp: Fingerprint | null, countForLoop: boolean, thread = ""): SessionState {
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
      const t = this.thread(s, thread);
      t.loop.record(fp?.hash ?? null);
      t.last = fp;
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
    if (loop.enabled && this.streak(s) >= Math.max(2, loop.identicalLoopThreshold - 1)) return "WARNING";
    return "HEALTHY";
  }

  /** Manual kill switch (or a team policy). A null key trips every session. */
  trip(key: string | null, detail: string, kind: Trip["kind"] = "manual"): Trip {
    const trip: Trip = { kind, detail, at: this.now() };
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
      s.threads.clear();
    }
  }

  /** Clears the all-sessions trip only, leaving per-session state alone. */
  clearGlobal(): void {
    this.globalTrip = null;
  }

  get global(): Trip | null {
    return this.globalTrip;
  }

  list(): SessionState[] {
    return [...this.sessions.values()];
  }

  thread(s: SessionState, id: string): ThreadState {
    let t = s.threads.get(id);
    if (!t) {
      t = { loop: new LoopTracker(Math.max(this.cfg.loop.windowSize, this.cfg.loop.identicalLoopThreshold)), last: null };
      s.threads.set(id, t);
    }
    return t;
  }

  /** The longest current streak across the session's threads. */
  streak(s: SessionState): number {
    let max = 0;
    for (const t of s.threads.values()) max = Math.max(max, t.loop.streak());
    return max;
  }

  /** The identical-call count at which a loop is blocked, or null if loops are never blocked. */
  get loopStopAt(): number | null {
    const { mode, identicalLoopThreshold, stopAfter } = this.cfg.loop;
    return mode === "stop" ? identicalLoopThreshold : mode === "nudge" ? stopAfter : null;
  }

  private nudgeFor(s: SessionState, thread: string): Nudge | null {
    const { loop } = this.cfg;
    if (!loop.enabled || loop.mode === "stop") return null;
    const t = s.threads.get(thread);
    const streak = t?.loop.streak() ?? 0;
    if (!t?.last || streak < loop.identicalLoopThreshold) return null;
    return { streak, kind: t.last.kind, preview: t.last.preview, stopAfter: this.loopStopAt };
  }

  private evaluate(s: SessionState, thread: string): Trip | null {
    const { loop, spend } = this.cfg;
    const at = this.now();
    const t = s.threads.get(thread);
    const streak = t?.loop.streak() ?? 0;
    const stopAt = this.loopStopAt;
    if (loop.enabled && stopAt !== null && streak >= stopAt) {
      const what = t?.last?.kind === "text" ? "identical output" : "identical tool call loop";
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
