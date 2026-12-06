/**
 * Wire contract between a local LoopCap (the client) and a LoopCap Teams server.
 *
 * Privacy rule: nothing here may carry prompts, responses, tool-call previews,
 * fingerprints, API keys or request headers. Only counts, costs, model names,
 * timings and breaker outcomes leave the developer's machine.
 */
import type { LoopMode, ProviderName, TripKind } from "./events.js";

/** One usage or breaker outcome, stripped down for the team server. */
export type TeamEvent =
  | {
      type: "turn";
      at: number;
      session: string;
      provider: ProviderName;
      model: string;
      costUsd: number;
      priced: boolean;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
    }
  | { type: "blocked"; at: number; session: string; provider: ProviderName; model: string; savedUsd: number; tripKind: TripKind }
  | { type: "trip"; at: number; session: string | null; tripKind: TripKind; detail: string }
  | { type: "nudge"; at: number; session: string; provider: ProviderName; model: string; streak: number };

/** POST /v1/ingest */
export interface IngestBatch {
  /** Who is spending: a developer, CI job or agent name. */
  member: string;
  project: string | null;
  /** Client version, e.g. "loopcap/0.2.0". */
  client: string;
  events: TeamEvent[];
}

/** Breaker settings an admin can set for the whole team. Unset fields keep local values. */
export interface TeamBreakerOverrides {
  maxSessionSpendUsd?: number;
  maxBurnRatePerMinUsd?: number;
  identicalLoopThreshold?: number;
  loopMode?: LoopMode;
  stopAfter?: number;
}

/** What an admin stores with PUT /v1/policy. */
export interface TeamPolicyInput {
  breakers?: TeamBreakerOverrides;
  /** Monthly (UTC calendar month) budget per member, in USD; null for none. */
  memberMonthlyBudgetUsd?: number | null;
  /** Monthly budget for the whole team, in USD; null for none. */
  teamMonthlyBudgetUsd?: number | null;
}

/** GET /v1/policy?member=... : what one client should enforce right now. */
export interface TeamPolicy {
  breakers: TeamBreakerOverrides;
  budget: {
    /** Set when a monthly budget is used up; the client then blocks all requests. */
    exceeded: { scope: "member" | "team"; limitUsd: number; spentUsd: number } | null;
    memberSpentUsd: number;
    memberLimitUsd: number | null;
    teamSpentUsd: number;
    teamLimitUsd: number | null;
  };
}

/** GET /v1/report?from=&to= (admin). Totals over the period. */
export interface TeamReport {
  from: number;
  to: number;
  totals: ReportRow;
  byMember: (ReportRow & { member: string })[];
  byProject: (ReportRow & { project: string | null })[];
  byModel: (ReportRow & { model: string })[];
}

export interface ReportRow {
  spendUsd: number;
  savedUsd: number;
  turns: number;
  trips: number;
  nudges: number;
  blocked: number;
  /** Turns whose model had no price, so their spend is understated. */
  unpricedTurns: number;
}
