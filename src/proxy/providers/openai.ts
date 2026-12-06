import { randomUUID } from "node:crypto";
import { formatSse } from "../sse.js";
import {
  type Accumulator,
  emptyTurn,
  type Provider,
  type SseEvent,
  type ToolCall,
  type TripReply,
  type Turn,
  type Usage,
} from "../types.js";
import { parseJson, respond } from "./shared.js";

interface OpenAIUsage {
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  prompt_tokens_details?: { cached_tokens?: number | null } | null;
}

interface FunctionCall {
  name?: string;
  arguments?: string;
}

interface Chunk {
  model?: string;
  choices?: {
    index?: number;
    delta?: { content?: string | null; tool_calls?: { index?: number; function?: FunctionCall }[] };
    finish_reason?: string | null;
  }[];
  usage?: OpenAIUsage | null;
}

interface Completion {
  model?: string;
  choices?: {
    index?: number;
    message?: { content?: string | null; tool_calls?: { function?: FunctionCall }[] };
    finish_reason?: string | null;
  }[];
  usage?: OpenAIUsage | null;
}

/** `prompt_tokens` includes cached tokens, so they are split out here. */
export function applyUsage(target: Usage, u: OpenAIUsage): void {
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
  target.inputTokens = Math.max(0, (u.prompt_tokens ?? 0) - cached);
  target.cacheReadTokens = cached;
  target.outputTokens = u.completion_tokens ?? 0;
}

class StreamAccumulator implements Accumulator {
  private readonly t = emptyTurn();
  private readonly tools = new Map<number, ToolCall>();

  push(e: SseEvent): void {
    if (e.data === "[DONE]") return;
    const c = parseJson<Chunk>(e.data);
    if (!c) return;
    if (c.model) this.t.model = c.model;
    if (c.usage) applyUsage(this.t.usage, c.usage);
    // Only the first choice is tracked; n > 1 is rare for agents.
    const choice = c.choices?.find((ch) => (ch.index ?? 0) === 0);
    if (!choice) return;
    if (choice.delta?.content) this.t.text += choice.delta.content;
    for (const tc of choice.delta?.tool_calls ?? []) {
      const i = tc.index ?? 0;
      const call = this.tools.get(i) ?? { name: "", args: "" };
      call.name += tc.function?.name ?? "";
      call.args += tc.function?.arguments ?? "";
      this.tools.set(i, call);
    }
    if (choice.finish_reason) this.t.stopReason = choice.finish_reason;
  }

  turn(): Turn {
    this.t.toolCalls = [...this.tools.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
    return this.t;
  }
}

function fromJson(body: unknown): Turn {
  const c = body as Completion;
  const t = emptyTurn();
  t.model = c.model ?? null;
  if (c.usage) applyUsage(t.usage, c.usage);
  const choice = c.choices?.find((ch) => (ch.index ?? 0) === 0);
  t.text = choice?.message?.content ?? "";
  t.stopReason = choice?.finish_reason ?? null;
  t.toolCalls = (choice?.message?.tool_calls ?? []).map((tc) => ({
    name: tc.function?.name ?? "",
    args: tc.function?.arguments ?? "",
  }));
  return t;
}

function tripResponse({ model, message, stream, includeUsage, kind }: TripReply): Response {
  const id = `chatcmpl-loopcap-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  if (!stream) {
    const completion = {
      id, object: "chat.completion", created, model,
      choices: [{ index: 0, message: { role: "assistant", content: message, refusal: null }, logprobs: null, finish_reason: "stop" }],
      usage,
    };
    return respond(JSON.stringify(completion), { stream, tripped: kind });
  }
  const base = { id, object: "chat.completion.chunk", created, model };
  const chunks: object[] = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: message }, logprobs: null, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: "stop" }] },
  ];
  if (includeUsage) chunks.push({ ...base, choices: [], usage });
  const body = chunks.map((c) => formatSse(null, c)).join("") + formatSse(null, "[DONE]");
  return respond(body, { stream, tripped: kind });
}

export const openai: Provider = {
  name: "openai",
  accumulator: () => new StreamAccumulator(),
  fromJson,
  tripResponse,
  errorResponse: (status, message) =>
    respond(JSON.stringify({ error: { message, type: "loopcap_error", param: null, code: null } }), {
      stream: false,
      status,
    }),
  injectNudge(body, text) {
    // After the tool results; a user message may follow tool messages.
    const messages = body.messages;
    if (!Array.isArray(messages) || messages.length === 0) return false;
    messages.push({ role: "user", content: text });
    return true;
  },
  isUsageOnlyChunk(e) {
    if (e.data === "[DONE]") return false;
    const c = parseJson<Chunk>(e.data);
    return !!c && Array.isArray(c.choices) && c.choices.length === 0 && c.usage != null;
  },
};
