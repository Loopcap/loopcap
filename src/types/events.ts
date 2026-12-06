/**
 * Shared contract between the proxy (src/), the dashboard server and the
 * dashboard UI (web/). Change it here first; both sides build against it.
 * Contains no secrets: never add prompts, API keys or request headers.
 */

export type ProviderName = "anthropic" | "openai";

/** Token counts for one response, normalized across providers. */
export interface Usage {
  /** Input tokens billed at the base rate. Excludes cache reads and writes. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  /** Anthropic server-side web searches, billed per request. */
  webSearchRequests: number;
}

export type Health = "HEALTHY" | "WARNING" | "TRIPPED";

/**
 * What the loop breaker does once a call repeats `identicalLoopThreshold` times:
 * - "nudge": tell the agent it is looping (a note added to its next request), then
 *   block once the call has repeated `stopAfter` times.
 * - "stop": block right away.
 * - "nudge-only": keep nudging, never block for loops.
 */
export type LoopMode = "nudge" | "stop" | "nudge-only";

export type TripKind = "loop" | "session_cap" | "burn_rate" | "manual" | "team_budget";

export interface TripReason {
  kind: TripKind;
  /** Human-readable, e.g. "identical tool call loop detected 3x". */
  detail: string;
  /** Epoch milliseconds. */
  at: number;
}

/** The repeated turns behind a loop trip, for the side-by-side inspector. */
export interface LoopDiff {
  fingerprint: string;
  repeats: number;
  /** The identical turns, oldest first. Previews are canonical tool calls or text. */
  turns: { id: string; at: number; preview: string }[];
  /** The turn just before the loop began, for contrast; null if there was none. */
  before: { id: string; at: number; preview: string } | null;
}

/** One finished upstream response. */
export interface TurnEvent {
  type: "turn";
  at: number;
  id: string;
  /** Session run id (session key plus start time). */
  session: string;
  provider: ProviderName;
  model: string;
  status: number;
  /** False if the client disconnected before the response finished. */
  complete: boolean;
  latencyMs: number;
  usage: Usage;
  costUsd: number;
  /** False when the model is missing from pricing.json; costUsd is then 0. */
  priced: boolean;
  fingerprint: string | null;
  preview: string | null;
  /** Consecutive identical turns ending with this one. */
  streak: number;
  health: Health;
  sessionSpentUsd: number;
}

export type LoopCapEvent =
  | TurnEvent
  | { type: "blocked"; at: number; id: string; session: string; provider: ProviderName; model: string; trip: TripReason; savedUsd: number }
  | { type: "trip"; at: number; session: string | null; trip: TripReason; loop: LoopDiff | null }
  | { type: "reset"; at: number; session: string | null }
  | { type: "warning"; at: number; message: string }
  /** LoopCap added a loop warning to a request before sending it upstream. */
  | { type: "nudge"; at: number; id: string; session: string; provider: ProviderName; model: string; streak: number; preview: string; stopAfter: number | null };

export interface Limits {
  maxSessionSpendUsd: number;
  maxBurnRatePerMinUsd: number;
  identicalLoopThreshold: number;
  loopMode: LoopMode;
  /** Identical calls at which a nudged loop is blocked; null when it never is. */
  stopAfter: number | null;
  warnAtFraction: number;
}

/** Live state of one session's breaker. */
export interface CircuitState {
  /** Session header value, or "default". Use this for trip/reset requests. */
  key: string;
  id: string;
  health: Health;
  /** The session's own trip; a global trip is reported in DashboardSnapshot.globalTrip. */
  trip: TripReason | null;
  startedAt: number;
  lastSeenAt: number;
  spentUsd: number;
  /** Spend counted against maxSessionSpendUsd (cleared by reset). */
  capSpendUsd: number;
  savedUsd: number;
  /** Spend over the last 60 seconds. */
  burnRateUsdPerMin: number;
  /** Input plus output tokens per second over the last 60 seconds. */
  tokensPerSec: number;
  turns: number;
  blocked: number;
  /** Loop warnings sent to the agent. */
  nudges: number;
  streak: number;
}

export interface DashboardSnapshot {
  at: number;
  limits: Limits;
  globalTrip: TripReason | null;
  sessions: CircuitState[];
  /** Most recent events, oldest first. */
  recent: LoopCapEvent[];
}

/**
 * Messages on GET /api/events (Server-Sent Events, dashboard origin :4001).
 * The first message is always a snapshot; a fresh snapshot follows every trip or reset.
 */
export type DashboardMessage =
  | { type: "snapshot"; snapshot: DashboardSnapshot }
  | { type: "event"; event: LoopCapEvent };

/**
 * Body of POST /api/trip and POST /api/reset on the dashboard origin.
 * Omit `session` to act on every session. Requests must send
 * content-type: application/json and an Origin of the dashboard itself.
 */
export interface ControlRequest {
  session?: string;
}
