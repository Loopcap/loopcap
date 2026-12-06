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

interface AnthropicUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number | null;
    ephemeral_1h_input_tokens?: number | null;
  } | null;
  server_tool_use?: { web_search_requests?: number | null } | null;
}

interface Block {
  type?: string;
  name?: string;
  text?: string;
  input?: unknown;
}

interface StreamEvent {
  type?: string;
  index?: number;
  message?: { model?: string; usage?: AnthropicUsage };
  content_block?: Block;
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string | null };
  usage?: AnthropicUsage;
}

interface Message {
  model?: string;
  content?: Block[];
  stop_reason?: string | null;
  usage?: AnthropicUsage;
}

/** Copies the fields present in `u` onto `target`. Stream events report running totals. */
export function applyUsage(target: Usage, u: AnthropicUsage): void {
  if (u.input_tokens != null) target.inputTokens = u.input_tokens;
  if (u.output_tokens != null) target.outputTokens = u.output_tokens;
  if (u.cache_read_input_tokens != null) target.cacheReadTokens = u.cache_read_input_tokens;
  if (u.cache_creation) {
    target.cacheWrite5mTokens = u.cache_creation.ephemeral_5m_input_tokens ?? 0;
    target.cacheWrite1hTokens = u.cache_creation.ephemeral_1h_input_tokens ?? 0;
  } else if (u.cache_creation_input_tokens != null) {
    // Without the breakdown, assume the default 5-minute cache.
    target.cacheWrite5mTokens = u.cache_creation_input_tokens;
    target.cacheWrite1hTokens = 0;
  }
  const searches = u.server_tool_use?.web_search_requests;
  if (searches != null) target.webSearchRequests = searches;
}

const isTool = (b: Block) => b.type === "tool_use" || b.type === "server_tool_use";

class StreamAccumulator implements Accumulator {
  private readonly t = emptyTurn();
  private readonly tools = new Map<number, ToolCall & { initial: string }>();

  push(e: SseEvent): void {
    const ev = parseJson<StreamEvent>(e.data);
    if (!ev) return;
    switch (ev.type) {
      case "message_start":
        if (ev.message?.model) this.t.model = ev.message.model;
        if (ev.message?.usage) applyUsage(this.t.usage, ev.message.usage);
        break;
      case "content_block_start": {
        const b = ev.content_block;
        if (!b || ev.index === undefined) break;
        if (isTool(b)) {
          this.tools.set(ev.index, { name: b.name ?? "", args: "", initial: JSON.stringify(b.input ?? {}) });
        } else if (b.type === "text" && b.text) {
          this.t.text += b.text;
        }
        break;
      }
      case "content_block_delta": {
        const d = ev.delta;
        if (d?.type === "text_delta" && d.text) this.t.text += d.text;
        if (d?.type === "input_json_delta" && d.partial_json && ev.index !== undefined) {
          const tool = this.tools.get(ev.index);
          if (tool) tool.args += d.partial_json;
        }
        break;
      }
      case "message_delta":
        if (ev.usage) applyUsage(this.t.usage, ev.usage);
        if (ev.delta?.stop_reason) this.t.stopReason = ev.delta.stop_reason;
        break;
    }
  }

  turn(): Turn {
    this.t.toolCalls = [...this.tools.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, c]) => ({ name: c.name, args: c.args || c.initial }));
    return this.t;
  }
}

function fromJson(body: unknown): Turn {
  const m = body as Message;
  const t = emptyTurn();
  t.model = m.model ?? null;
  t.stopReason = m.stop_reason ?? null;
  if (m.usage) applyUsage(t.usage, m.usage);
  for (const b of m.content ?? []) {
    if (isTool(b)) t.toolCalls.push({ name: b.name ?? "", args: JSON.stringify(b.input ?? {}) });
    else if (b.type === "text" && b.text) t.text += b.text;
  }
  return t;
}

function tripResponse({ model, message, stream, kind }: TripReply): Response {
  const id = `msg_loopcap_${randomUUID().replaceAll("-", "")}`;
  const usage = { input_tokens: 0, output_tokens: 0 };
  if (!stream) {
    const msg = {
      id, type: "message", role: "assistant", model,
      content: [{ type: "text", text: message }],
      stop_reason: "end_turn", stop_sequence: null, usage,
    };
    return respond(JSON.stringify(msg), { stream, tripped: kind });
  }
  const body = [
    formatSse("message_start", {
      type: "message_start",
      message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage },
    }),
    formatSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    formatSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: message } }),
    formatSse("content_block_stop", { type: "content_block_stop", index: 0 }),
    formatSse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 0 },
    }),
    formatSse("message_stop", { type: "message_stop" }),
  ].join("");
  return respond(body, { stream, tripped: kind });
}

export const anthropic: Provider = {
  name: "anthropic",
  accumulator: () => new StreamAccumulator(),
  fromJson,
  tripResponse,
  errorResponse: (status, message) =>
    respond(JSON.stringify({ type: "error", error: { type: "api_error", message } }), { stream: false, status }),
  isUsageOnlyChunk: () => false,
  injectNudge(body, text) {
    // The agent's next request ends with a user message carrying the tool results.
    // A text block may follow tool_result blocks in the same message.
    const messages = body.messages;
    if (!Array.isArray(messages)) return false;
    const last = messages.at(-1) as { role?: unknown; content?: unknown } | undefined;
    if (!last || last.role !== "user") return false;
    const block = { type: "text", text };
    if (typeof last.content === "string") last.content = [{ type: "text", text: last.content }, block];
    else if (Array.isArray(last.content)) last.content.push(block);
    else return false;
    return true;
  },
};
