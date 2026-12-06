import type { ProviderName, Usage } from "../types/events.js";

export type { ProviderName, Usage };

export interface ToolCall {
  name: string;
  /** Arguments as the model sent them (usually JSON text). */
  args: string;
}

/** What LoopCap learned from one model response. */
export interface Turn {
  /** Model reported by the provider, or null if the response did not say. */
  model: string | null;
  usage: Usage;
  toolCalls: ToolCall[];
  text: string;
  stopReason: string | null;
}

export interface SseEvent {
  event: string | null;
  data: string;
  /** The event's exact text, including its terminating blank line. */
  raw: string;
}

/** Builds a Turn from a provider's stream, one SSE event at a time. */
export interface Accumulator {
  push(event: SseEvent): void;
  turn(): Turn;
}

export interface TripReply {
  model: string;
  message: string;
  stream: boolean;
  /** OpenAI: whether the client asked for a usage chunk. */
  includeUsage: boolean;
  kind: string;
}

export interface Provider {
  name: ProviderName;
  accumulator(): Accumulator;
  /** Reads a non-streaming response body. */
  fromJson(body: unknown): Turn;
  /** A valid provider response that ends the agent's turn with `message`. */
  tripResponse(reply: TripReply): Response;
  errorResponse(status: number, message: string): Response;
  /**
   * Adds LoopCap's loop warning to a request body, in place, after everything the
   * agent sent, so cached prompt prefixes stay valid. Returns false if the body has
   * no messages to add it to.
   */
  injectNudge(body: Record<string, unknown>, text: string): boolean;
  /** True for OpenAI's trailing chunk that carries usage and no choices. */
  isUsageOnlyChunk(event: SseEvent): boolean;
}

export const emptyUsage = (): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  webSearchRequests: 0,
});

export const emptyTurn = (): Turn => ({
  model: null,
  usage: emptyUsage(),
  toolCalls: [],
  text: "",
  stopReason: null,
});
