import { formatSse } from "./sse.js";
import type { ProviderName } from "./types.js";

/**
 * Header that routes a metered request to the built-in simulated upstream.
 * "1": an agent that ignores LoopCap's loop warnings. "listens": one that heeds them.
 */
export const DEMO_HEADER = "x-loopcap-demo";

const TOOL_NAME = "bash";
const TOOL_ARGS = '{"command":"npm test"}';
// 62,000 input and 2,800 output tokens: about $0.15 at $2 / $10 per MTok.
const INPUT_TOKENS = 62_000;
const OUTPUT_TOKENS = 2_800;
const STEP_MS = 90;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Emits frames one at a time with a short pause, so streaming is visible. */
function paced(frames: string[], signal?: AbortSignal | null): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    async pull(controller) {
      if (i >= frames.length || signal?.aborted) return controller.close();
      if (i > 0) await sleep(STEP_MS);
      controller.enqueue(enc.encode(frames[i++]));
    },
  });
}

const sse = (stream: ReadableStream<Uint8Array>) =>
  new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });

const GIVE_UP = "The tests fail the same way every time, so running them again won't help. " +
  "Stopping here: test/auth.test.ts expects a TEST_DB_URL environment variable that isn't set. Can you set it, or tell me which database to use?";
// A heeded warning ends the turn with a short answer, so it costs much less than a tool call.
const GIVE_UP_OUTPUT_TOKENS = 120;

function anthropicText(stream: boolean, signal?: AbortSignal | null): Response {
  const model = "claude-sonnet-5-5";
  const usage = { input_tokens: INPUT_TOKENS, output_tokens: GIVE_UP_OUTPUT_TOKENS };
  if (!stream) {
    return Response.json({ id: "msg_sim", type: "message", role: "assistant", model, stop_reason: "end_turn", content: [{ type: "text", text: GIVE_UP }], usage });
  }
  const ev = (e: { type: string; [k: string]: unknown }) => formatSse(e.type, e);
  return sse(paced([
    ev({ type: "message_start", message: { id: "msg_sim", type: "message", role: "assistant", model, content: [], usage: { ...usage, output_tokens: 1 } } }),
    ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: GIVE_UP } }),
    ev({ type: "content_block_stop", index: 0 }),
    ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: GIVE_UP_OUTPUT_TOKENS } }),
    ev({ type: "message_stop" }),
  ], signal));
}

function anthropic(stream: boolean, signal?: AbortSignal | null): Response {
  const model = "claude-sonnet-5-5";
  const input = { command: "npm test" };
  if (!stream) {
    return Response.json({
      id: "msg_sim", type: "message", role: "assistant", model, stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_sim", name: TOOL_NAME, input }],
      usage: { input_tokens: INPUT_TOKENS, output_tokens: OUTPUT_TOKENS },
    });
  }
  const ev = (e: { type: string; [k: string]: unknown }) => formatSse(e.type, e);
  const delta = (partial_json: string) => ev({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json } });
  return sse(paced([
    ev({ type: "message_start", message: { id: "msg_sim", type: "message", role: "assistant", model, content: [], usage: { input_tokens: INPUT_TOKENS, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
    ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Running the tests again." } }),
    ev({ type: "content_block_stop", index: 0 }),
    ev({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_sim", name: TOOL_NAME, input: {} } }),
    delta('{"command":'),
    delta(' "npm test"}'),
    ev({ type: "content_block_stop", index: 1 }),
    ev({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: OUTPUT_TOKENS } }),
    ev({ type: "message_stop" }),
  ], signal));
}

function openai(stream: boolean, includeUsage: boolean, signal?: AbortSignal | null): Response {
  const model = "gpt-6.1-sol";
  const usage = { prompt_tokens: INPUT_TOKENS, completion_tokens: OUTPUT_TOKENS, total_tokens: INPUT_TOKENS + OUTPUT_TOKENS, prompt_tokens_details: { cached_tokens: 0 } };
  if (!stream) {
    return Response.json({
      id: "chatcmpl-sim", object: "chat.completion", created: 0, model,
      choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "call_sim", type: "function", function: { name: TOOL_NAME, arguments: TOOL_ARGS } }] } }],
      usage,
    });
  }
  const chunk = (delta: object, finish: string | null = null) =>
    formatSse(null, { id: "chatcmpl-sim", object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }] });
  const call = (fn: object) => ({ tool_calls: [{ index: 0, function: fn }] });
  const frames = [
    chunk({ role: "assistant", content: null }),
    chunk({ tool_calls: [{ index: 0, id: "call_sim", type: "function", function: { name: TOOL_NAME, arguments: "" } }] }),
    chunk(call({ arguments: '{"command":' })),
    chunk(call({ arguments: ' "npm test"}' })),
    chunk({}, "tool_calls"),
  ];
  if (includeUsage) frames.push(formatSse(null, { id: "chatcmpl-sim", object: "chat.completion.chunk", created: 0, model, choices: [], usage }));
  frames.push(formatSse(null, "[DONE]"));
  return sse(paced(frames, signal));
}

/**
 * The offline upstream behind the demo header. It answers the same tool call every
 * time (unless it listens and was warned) and never touches the network.
 */
export function simulateUpstream(
  name: ProviderName,
  body: { stream?: unknown; stream_options?: { include_usage?: unknown } | null; messages?: unknown },
  listens = false,
  signal?: AbortSignal | null,
): Response {
  const stream = body.stream === true;
  const warned = Array.isArray(body.messages) && JSON.stringify(body.messages.at(-1) ?? null).includes("[LoopCap] Loop warning");
  if (listens && warned && name === "anthropic") return anthropicText(stream, signal);
  return name === "anthropic" ? anthropic(stream, signal) : openai(stream, body.stream_options?.include_usage === true, signal);
}
