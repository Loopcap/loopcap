import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/proxy/config.js";
import { Engine } from "../src/proxy/engine.js";
import { loadPricing } from "../src/proxy/pricing.js";
import { providers } from "../src/proxy/providers/index.js";
import { createProxyApp } from "../src/proxy/server.js";
import type { LoopCapEvent } from "../src/types/events.js";

type Body = { messages: { role: string; content: unknown }[] } & Record<string, unknown>;

/** A Claude Code-style conversation: the last user message carries a cached tool result. */
const agentBody = (): Body => ({
  model: "claude-haiku-5-5",
  tools: [{ name: "Bash" }],
  messages: [
    { role: "user", content: "Run the tests." },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "1 failing", cache_control: { type: "ephemeral" } }] },
  ],
});

const bashTurn = (command = "npm test") =>
  Response.json({ id: "m", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "t", name: "Bash", input: { command } }], usage: { input_tokens: 100, output_tokens: 20 } });

function setup(loop: object = {}) {
  const sent: Body[] = [];
  let next = () => bashTurn();
  const upstream = new Hono();
  upstream.post("*", async (c) => { sent.push(await c.req.json()); return next(); });
  const config = parseConfig({ breakers: { loop } });
  const engine = new Engine(config, loadPricing());
  const app = createProxyApp({ config, engine, fetch: async (url, init) => upstream.request(url, init) });
  const events: LoopCapEvent[] = [];
  engine.bus.subscribe((e) => events.push(e));
  const send = () => app.request("/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(agentBody()) });
  return { sent, send, events, engine, reply: (r: () => Response) => { next = r; } };
}

const lastBlock = (b: Body | undefined) => {
  const content = b?.messages.at(-1)?.content;
  return Array.isArray(content) ? (content.at(-1) as { type: string; text?: string }) : null;
};

describe("loop nudges (default mode)", () => {
  it("warns the agent from the 3rd identical call, then blocks after the 5th", async () => {
    const { sent, send, events } = setup();
    for (let i = 0; i < 3; i++) expect((await send()).headers.get("x-loopcap-nudged")).toBeNull();
    expect(sent.slice(0, 3).map(lastBlock).every((b) => b?.type === "tool_result")).toBe(true);

    const fourth = await send();
    expect(fourth.headers.get("x-loopcap-nudged")).toBe("3");
    const content = sent[3]?.messages.at(-1)?.content as object[];
    // The cached tool result is untouched; the warning comes after it.
    expect(content[0]).toEqual((agentBody().messages[2]?.content as object[])[0]);
    expect(content).toHaveLength(2);
    expect(lastBlock(sent[3])?.text).toBe(
      '[LoopCap] Loop warning: your last 3 responses made the identical tool call Bash({"command":"npm test"}). ' +
      "Repeating it is unlikely to change the result. Try a different approach, or stop and tell the user what is blocking you. " +
      "If you repeat it 2 more times, LoopCap will stop this session until the user resets it.");
    // Everything else in the request is unchanged.
    expect({ ...sent[3], messages: sent[3]?.messages.slice(0, 2) }).toEqual({ ...agentBody(), messages: agentBody().messages.slice(0, 2) });

    expect(lastBlock((await send(), sent[4]))?.text).toContain("If you repeat it once more");
    const blocked = await send();
    expect(blocked.headers.get("x-loopcap-tripped")).toBe("loop");
    expect(sent).toHaveLength(5);
    const nudges = events.filter((e) => e.type === "nudge");
    expect(nudges.map((e) => e.type === "nudge" && [e.streak, e.stopAfter])).toEqual([[3, 5], [4, 5]]);
  });

  it("stops warning once the agent changes course", async () => {
    const { sent, send, reply, engine } = setup();
    for (let i = 0; i < 3; i++) await send();
    reply(() => bashTurn("cat test/output.log"));
    expect((await send()).headers.get("x-loopcap-nudged")).toBe("3");
    expect((await send()).headers.get("x-loopcap-nudged")).toBeNull();
    expect(lastBlock(sent[4])?.type).toBe("tool_result");
    expect(engine.snapshot().sessions[0]).toMatchObject({ nudges: 1 });
  });

  it("honours a custom stopAfter", async () => {
    const { sent, send } = setup({ stopAfter: 7 });
    for (let i = 0; i < 7; i++) expect((await send()).headers.get("x-loopcap-tripped")).toBeNull();
    expect((await send()).headers.get("x-loopcap-tripped")).toBe("loop");
    expect(sent).toHaveLength(7);
    expect(sent.filter((b) => lastBlock(b)?.type === "text")).toHaveLength(4);
  });

  it("never blocks loops in nudge-only mode", async () => {
    const { sent, send, engine } = setup({ mode: "nudge-only" });
    for (let i = 0; i < 10; i++) expect((await send()).headers.get("x-loopcap-tripped")).toBeNull();
    expect(lastBlock(sent[9])?.text).not.toContain("LoopCap will stop");
    expect(engine.snapshot().limits).toMatchObject({ loopMode: "nudge-only", stopAfter: null });
  });

  it("rejects a stopAfter that is not above the warning threshold", () => {
    expect(() => parseConfig({ breakers: { loop: { stopAfter: 3 } } })).toThrow(/stopAfter must be greater/);
    expect(() => parseConfig({ breakers: { loop: { mode: "stop", stopAfter: 3 } } })).not.toThrow();
  });
});

describe("injectNudge", () => {
  it("Anthropic: converts string content to blocks and refuses bodies without a final user message", () => {
    const body: Record<string, unknown> = { messages: [{ role: "user", content: "hi" }] };
    expect(providers.anthropic.injectNudge(body, "warn")).toBe(true);
    expect(body.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }, { type: "text", text: "warn" }] }]);
    expect(providers.anthropic.injectNudge({ messages: [] }, "warn")).toBe(false);
    expect(providers.anthropic.injectNudge({ messages: [{ role: "assistant", content: "x" }] }, "warn")).toBe(false);
  });

  it("OpenAI: appends a user message after the tool results", () => {
    const body: Record<string, unknown> = { messages: [{ role: "tool", tool_call_id: "c", content: "out" }] };
    expect(providers.openai.injectNudge(body, "warn")).toBe(true);
    expect(body.messages).toEqual([{ role: "tool", tool_call_id: "c", content: "out" }, { role: "user", content: "warn" }]);
  });
});
