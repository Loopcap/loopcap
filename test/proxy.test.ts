import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/proxy/config.js";
import { Engine } from "../src/proxy/engine.js";
import type { LoopCapEvent, TurnEvent } from "../src/types/events.js";
import { loadPricing } from "../src/proxy/pricing.js";
import { providers } from "../src/proxy/providers/index.js";
import { createProxyApp } from "../src/proxy/server.js";
import { SseParser } from "../src/proxy/sse.js";
import type { Provider } from "../src/proxy/types.js";

const anthropicSse = (events: { type: string }[]) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const openaiSse = (chunks: object[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";

/** Streams text in small pieces so events arrive split across chunks. */
function trickle(text: string, size = 7): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let i = 0;
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) return c.close();
      c.enqueue(bytes.slice(i, (i += size)));
    },
  });
}

function replay(provider: Provider, text: string) {
  const p = new SseParser();
  const acc = provider.accumulator();
  for (const e of [...p.push(text), ...p.flush()]) acc.push(e);
  return acc.turn();
}

function setup(config: object, reply: (n: number) => Response) {
  const calls: { headers: Headers; body: Record<string, any> }[] = [];
  const upstream = new Hono();
  upstream.post("*", async (c) => {
    calls.push({ headers: c.req.raw.headers, body: await c.req.json() });
    return reply(calls.length);
  });
  const cfg = parseConfig(config);
  const engine = new Engine(cfg, loadPricing());
  const app = createProxyApp({ config: cfg, engine, fetch: async (url, init) => upstream.request(url, init) });
  const events: LoopCapEvent[] = [];
  engine.bus.subscribe((e) => events.push(e));
  const turns = () => events.filter((e): e is TurnEvent => e.type === "turn");
  return { app, engine, calls, turns, events };
}

const toolUse = (n: number) =>
  anthropicSse([
    { type: "message_start", message: { id: `msg_${n}`, model: "claude-sonnet-5-5", usage: { input_tokens: 1000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${n}`, name: "bash", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":' } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: ' "npm test"}' } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 50 } },
    { type: "message_stop" },
  ] as { type: string }[]);

describe("Anthropic proxy", () => {
  it("streams SSE unchanged, then trips on the third identical tool call (mode: stop)", async () => {
    const { app, engine, calls, turns, events } = setup({ breakers: { loop: { mode: "stop" } } }, (n) =>
      new Response(trickle(toolUse(n)), { headers: { "content-type": "text/event-stream" } }));
    const send = () =>
      app.request("/v1/messages", {
        method: "POST",
        headers: { "x-api-key": "sk-test", "anthropic-version": "2023-06-01", "accept-encoding": "gzip", "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-5-5", stream: true, max_tokens: 1024, messages: [] }),
      });

    for (let n = 1; n <= 3; n++) expect(await (await send()).text()).toBe(toolUse(n));
    expect(calls).toHaveLength(3);
    expect(calls[0]?.headers.get("x-api-key")).toBe("sk-test");
    expect(calls[0]?.headers.get("accept-encoding")).toBeNull();
    // 1000 input * $2 + 50 output * $10 per MTok
    expect(turns().map((t) => t.costUsd)).toEqual([0.0025, 0.0025, 0.0025].map((x) => expect.closeTo(x, 10)));
    expect(turns().map((t) => t.streak)).toEqual([1, 2, 3]);

    const blocked = await send();
    expect(calls).toHaveLength(3);
    expect(blocked.headers.get("x-loopcap-tripped")).toBe("loop");
    const turn = replay(providers.anthropic, await blocked.text());
    expect(turn.text).toMatch(/^\[LoopCap\] Circuit breaker tripped: identical tool call loop detected 3x \(~\$0\.0025 saved\)/);
    expect(turn.stopReason).toBe("end_turn");
    expect(events.some((e) => e.type === "trip")).toBe(true);

    engine.reset(null);
    await (await send()).text();
    expect(calls).toHaveLength(4);
  });

  it("enforces the session cap per session and does not forward the session header", async () => {
    const { app, calls } = setup({ breakers: { spend: { maxSessionSpendUsd: 0.004 } } }, (n) =>
      Response.json({ id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: `answer ${n}` }], stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 50 } }));
    const send = (session: string) =>
      app.request("/v1/messages", { method: "POST", headers: { "x-loopcap-session": session }, body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }) });

    await send("a");
    await send("a");
    const blocked = await send("a");
    expect(blocked.headers.get("x-loopcap-tripped")).toBe("session_cap");
    const body = (await blocked.json()) as { content: { text: string }[] };
    expect(body.content[0]?.text).toContain("session spend $0.0050 reached the $0.0040 cap");
    expect((await send("b")).headers.get("x-loopcap-tripped")).toBeNull();
    expect(calls).toHaveLength(3);
    expect(calls[0]?.headers.get("x-loopcap-session")).toBeNull();
  });
});

describe("OpenAI proxy", () => {
  const chunks = [
    { id: "c", object: "chat.completion.chunk", created: 1, model: "gpt-6.1-sol", choices: [{ index: 0, delta: { role: "assistant", content: "Hi" }, finish_reason: null }], usage: null },
    { id: "c", object: "chat.completion.chunk", created: 1, model: "gpt-6.1-sol", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: null },
  ];
  const usageChunk = { id: "c", object: "chat.completion.chunk", created: 1, model: "gpt-6.1-sol", choices: [], usage: { prompt_tokens: 1200, completion_tokens: 30, total_tokens: 1230, prompt_tokens_details: { cached_tokens: 200 } } };
  const full = openaiSse([...chunks, usageChunk]);
  const request = (streamOptions?: object) => ({
    method: "POST",
    headers: { authorization: "Bearer sk-test" },
    body: JSON.stringify({ model: "gpt-6.1-sol", stream: true, messages: [], ...(streamOptions ? { stream_options: streamOptions } : {}) }),
  });

  it("requests usage when the client did not, and hides the extra chunk", async () => {
    const { app, calls, turns } = setup({}, () => new Response(trickle(full), { headers: { "content-type": "text/event-stream" } }));
    const res = await app.request("/v1/chat/completions", request());
    expect(await res.text()).toBe(openaiSse(chunks));
    expect(calls[0]?.body.stream_options).toEqual({ include_usage: true });
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer sk-test");
    // 1000 input * $2 + 200 cached * $0.10 + 30 output * $10 per MTok
    expect(turns()[0]?.costUsd).toBeCloseTo(0.00232, 10);
  });

  it("passes the usage chunk through when the client asked for it", async () => {
    const { app } = setup({}, () => new Response(trickle(full), { headers: { "content-type": "text/event-stream" } }));
    const res = await app.request("/v1/chat/completions", request({ include_usage: true }));
    expect(await res.text()).toBe(full);
  });

  it("returns a well-formed completion stream when tripped", async () => {
    const { app, engine } = setup({}, () => new Response(trickle(full), { headers: { "content-type": "text/event-stream" } }));
    engine.trip(null);
    const res = await app.request("/v1/chat/completions", request());
    expect(res.headers.get("x-loopcap-tripped")).toBe("manual");
    const turn = replay(providers.openai, await res.text());
    expect(turn.text).toMatch(/^\[LoopCap\] Circuit breaker tripped: tripped manually/);
    expect(turn.stopReason).toBe("stop");
  });
});

describe("unmetered routing", () => {
  it("never sends Anthropic-marked or non-/v1 requests to OpenAI", async () => {
    const seen: string[] = [];
    const cfg = parseConfig({});
    const engine = new Engine(cfg, loadPricing());
    const app = createProxyApp({ config: cfg, engine, fetch: async (url) => (seen.push(url), new Response("{}")) });
    await app.request("/api/oauth/profile", { headers: { authorization: "Bearer t" } });
    await app.request("/v1/models", { headers: { "anthropic-beta": "x", authorization: "Bearer t" } });
    await app.request("/v1/models", { headers: { "x-api-key": "k" } });
    await app.request("/v1/embeddings", { method: "POST", headers: { authorization: "Bearer t" }, body: "{}" });
    expect(seen).toEqual([
      "https://api.anthropic.com/api/oauth/profile",
      "https://api.anthropic.com/v1/models",
      "https://api.anthropic.com/v1/models",
      "https://api.openai.com/v1/embeddings",
    ]);
  });
});

describe("loop detection with real agent traffic", () => {
  // A Claude Code-style tool call whose free-text description changes every time.
  const bashTurn = (n: number) =>
    Response.json({ id: `m${n}`, type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "tool_use",
      content: [{ type: "tool_use", id: `t${n}`, name: "Bash", input: { command: "ls", description: `List files, attempt ${n}` } }],
      usage: { input_tokens: 100, output_tokens: 20 } });
  const sideTurn = () =>
    Response.json({ id: "s", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", content: [], usage: { input_tokens: 50, output_tokens: 1 } });

  it("ignores description changes and side requests that offer different tools", async () => {
    let next: () => Response = () => bashTurn(0);
    const { app, calls } = setup({ breakers: { loop: { mode: "stop" } } }, () => next());
    const agent = (n: number) => { next = () => bashTurn(n); return app.request("/v1/messages", { method: "POST", body: JSON.stringify({ model: "claude-haiku-5-5", tools: [{ name: "Bash" }, { name: "Read" }], messages: [] }) }); };
    const side = () => { next = sideTurn; return app.request("/v1/messages", { method: "POST", body: JSON.stringify({ model: "claude-haiku-5-5", messages: [] }) }); };

    await agent(1); await side(); await agent(2); await side(); await agent(3);
    const blocked = await agent(4);
    expect(blocked.headers.get("x-loopcap-tripped")).toBe("loop");
    expect(calls).toHaveLength(5);
  });
});
