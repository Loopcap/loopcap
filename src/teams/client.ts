import { userInfo } from "node:os";
import type { Config } from "../proxy/config.js";
import type { Engine } from "../proxy/engine.js";
import { usd } from "../proxy/breaker.js";
import type { LoopCapEvent } from "../types/events.js";
import type { IngestBatch, TeamBreakerOverrides, TeamEvent, TeamPolicy } from "../types/teams.js";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface TeamClientOptions {
  url: string;
  token: string;
  member: string;
  project: string | null;
  client: string;
  flushMs: number;
  policyMs: number;
  fetch?: FetchLike;
}

/** Most events kept while the team server is unreachable; the oldest are dropped first. */
const MAX_QUEUE = 5000;
const MAX_BATCH = 500;

/** Strips a local event down to what the team server may see: no previews, fingerprints or text. */
export function toTeamEvent(e: LoopCapEvent): TeamEvent | null {
  switch (e.type) {
    case "turn": {
      const u = e.usage;
      return {
        type: "turn", at: e.at, session: e.session, provider: e.provider, model: e.model, costUsd: e.costUsd, priced: e.priced,
        inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens,
        cacheWriteTokens: u.cacheWrite5mTokens + u.cacheWrite1hTokens,
      };
    }
    case "blocked":
      // Requests blocked by a team budget still count as blocked, but not as savings:
      // the budget, not a runaway agent, stopped them.
      return { type: "blocked", at: e.at, session: e.session, provider: e.provider, model: e.model,
        savedUsd: e.trip.kind === "team_budget" ? 0 : e.savedUsd, tripKind: e.trip.kind };
    case "trip":
      if (e.trip.kind === "team_budget") return null;
      return { type: "trip", at: e.at, session: e.session, tripKind: e.trip.kind, detail: e.trip.detail };
    case "nudge":
      return { type: "nudge", at: e.at, session: e.session, provider: e.provider, model: e.model, streak: e.streak };
    default:
      return null;
  }
}

/** Reads Teams settings from config and the environment; null when Teams is off or no token is set. */
export function teamOptionsFrom(config: Config, version: string): TeamClientOptions | { error: string } | null {
  const t = config.teams;
  if (!t.url) return null;
  const token = process.env[t.tokenEnv];
  if (!token) return { error: `teams.url is set but ${t.tokenEnv} is empty, so team reporting is off.` };
  let member = t.member;
  if (!member) {
    try { member = userInfo().username; } catch { member = "unknown"; }
  }
  return {
    url: t.url, token, member, project: t.project, client: `loopcap/${version}`,
    flushMs: t.flushSeconds * 1000, policyMs: t.policySeconds * 1000,
  };
}

/**
 * Sends usage to a LoopCap Teams server and applies the team's policy. Runs beside
 * the proxy: a slow or unreachable server never delays or fails an agent's request.
 */
export class TeamClient {
  private queue: TeamEvent[] = [];
  private timers: NodeJS.Timeout[] = [];
  private unsubscribe: (() => void) | null = null;
  private flushing: Promise<void> | null = null;
  /** The local breaker settings, restored when a team override is removed. */
  private readonly local: { loop: Config["breakers"]["loop"]; spend: Config["breakers"]["spend"] };
  private readonly send: FetchLike;
  dropped = 0;
  lastError: string | null = null;
  policy: TeamPolicy | null = null;

  constructor(
    private readonly engine: Engine,
    private readonly config: Config,
    private readonly opts: TeamClientOptions,
  ) {
    this.local = { loop: { ...config.breakers.loop }, spend: { ...config.breakers.spend } };
    this.send = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  start(): void {
    this.unsubscribe = this.engine.bus.subscribe((e) => {
      const t = toTeamEvent(e);
      if (!t) return;
      this.queue.push(t);
      if (this.queue.length > MAX_QUEUE) this.dropped += this.queue.splice(0, this.queue.length - MAX_QUEUE).length;
    });
    const every = (ms: number, fn: () => Promise<unknown>) => {
      const timer = setInterval(() => void fn(), ms);
      timer.unref();
      this.timers.push(timer);
    };
    every(this.opts.flushMs, () => this.flush());
    every(this.opts.policyMs, () => this.syncPolicy());
    void this.syncPolicy();
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.flush();
  }

  get pending(): number {
    return this.queue.length;
  }

  /** Sends queued events. On failure they stay queued for the next attempt. */
  flush(): Promise<void> {
    this.flushing ??= this.flushOnce().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  private async flushOnce(): Promise<void> {
    while (this.queue.length > 0) {
      const events = this.queue.slice(0, MAX_BATCH);
      const batch: IngestBatch = { member: this.opts.member, project: this.opts.project, client: this.opts.client, events };
      try {
        const res = await this.request("POST", "/v1/ingest", batch);
        if (!res.ok) {
          this.lastError = `ingest failed: HTTP ${res.status}`;
          // A rejected batch (bad data) would fail forever; drop it rather than block the queue.
          if (res.status === 400 || res.status === 413) {
            this.queue.splice(0, events.length);
            this.dropped += events.length;
            continue;
          }
          return;
        }
        this.queue.splice(0, events.length);
        this.lastError = null;
      } catch (err) {
        this.lastError = `ingest failed: ${err instanceof Error ? err.message : String(err)}`;
        return;
      }
    }
  }

  /** Fetches and applies the team policy. Keeps the last policy if the server is unreachable. */
  async syncPolicy(): Promise<void> {
    try {
      const res = await this.request("GET", `/v1/policy?member=${encodeURIComponent(this.opts.member)}`);
      if (!res.ok) {
        this.lastError = `policy failed: HTTP ${res.status}`;
        return;
      }
      this.apply((await res.json()) as TeamPolicy);
    } catch (err) {
      this.lastError = `policy failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /** Applies a policy: breaker overrides on top of local settings, and the budget block. */
  apply(policy: TeamPolicy): void {
    this.policy = policy;
    const { loop, spend } = this.config.breakers;
    const o: TeamBreakerOverrides = policy.breakers ?? {};
    Object.assign(spend, this.local.spend);
    Object.assign(loop, this.local.loop);
    if (positive(o.maxSessionSpendUsd)) spend.maxSessionSpendUsd = o.maxSessionSpendUsd;
    if (positive(o.maxBurnRatePerMinUsd)) spend.maxBurnRatePerMinUsd = o.maxBurnRatePerMinUsd;
    const next = { ...loop };
    if (Number.isInteger(o.identicalLoopThreshold) && (o.identicalLoopThreshold ?? 0) >= 2) next.identicalLoopThreshold = o.identicalLoopThreshold!;
    if (o.loopMode === "nudge" || o.loopMode === "stop" || o.loopMode === "nudge-only") next.mode = o.loopMode;
    if (Number.isInteger(o.stopAfter) && (o.stopAfter ?? 0) >= 3) next.stopAfter = o.stopAfter!;
    // Same rule as the config file: in nudge mode, blocking must come after the warnings.
    if (next.mode !== "nudge" || next.stopAfter > next.identicalLoopThreshold) Object.assign(loop, next);

    const over = policy.budget?.exceeded;
    const global = this.engine.breakers.global;
    if (over) {
      const detail = `${over.scope === "team" ? "team" : "your"} monthly budget of ${usd(over.limitUsd)} is used up (${usd(over.spentUsd)} spent)`;
      if (global?.kind !== "team_budget" || global.detail !== detail) this.engine.trip(null, detail, "team_budget");
    } else if (global?.kind === "team_budget") {
      this.engine.clearGlobalTrip();
    }
  }

  private request(method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
    return this.send(this.opts.url.replace(/\/+$/, "") + path, {
      method,
      headers: { authorization: `Bearer ${this.opts.token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
  }
}

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
