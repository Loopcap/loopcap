import { describe, expect, it } from "vitest";
import { Breakers } from "../src/proxy/breaker.js";
import { loadConfig, parseConfig } from "../src/proxy/config.js";
import { fingerprint, LoopTracker } from "../src/proxy/loop.js";
import { costOf, loadPricing, resolveModel } from "../src/proxy/pricing.js";
import { SseParser } from "../src/proxy/sse.js";
import { emptyTurn, emptyUsage } from "../src/proxy/types.js";

const pricing = loadPricing();

describe("pricing", () => {
  it("prices Anthropic cache reads and both cache write durations", () => {
    const u = { ...emptyUsage(), inputTokens: 1000, outputTokens: 500, cacheReadTokens: 10_000, cacheWrite5mTokens: 2000, cacheWrite1hTokens: 1000 };
    // 1000*4 + 500*20 + 10000*0.2 + 2000*5 + 1000*8 = 34,000 per MTok
    expect(costOf(pricing, "claude-opus-5-5", u).usd).toBeCloseTo(0.034, 10);
  });

  it("switches to long-context rates when the whole prompt passes the threshold", () => {
    const small = { ...emptyUsage(), inputTokens: 90_000, outputTokens: 1000 };
    const large = { ...small, cacheReadTokens: 20_000 };
    expect(costOf(pricing, "claude-haiku-5-5", small).usd).toBeCloseTo(0.0095, 10);
    expect(costOf(pricing, "claude-haiku-5-5", large).usd).toBeCloseTo(0.0485, 10);
  });

  it("matches dated snapshots but never guesses for other versions", () => {
    expect(resolveModel(pricing, "claude-opus-4-5-20251101")).toBe("claude-opus-4-5");
    expect(resolveModel(pricing, "gpt-4o-2024-08-06")).toBe("gpt-4o");
    expect(resolveModel(pricing, "claude-opus-5-7")).toBeNull();
    expect(costOf(pricing, "claude-opus-5-7", { ...emptyUsage(), inputTokens: 5 })).toMatchObject({ usd: 0, priced: false });
  });
});

describe("loop fingerprint", () => {
  const tools = (args: string, name = "bash") => ({ ...emptyTurn(), toolCalls: [{ name, args }] });

  it("ignores key order and whitespace in tool arguments", () => {
    expect(fingerprint(tools('{"b":1,"a":[1,2]}'))?.hash).toBe(fingerprint(tools('{ "a": [1, 2],\n "b": 1 }'))?.hash);
    expect(fingerprint(tools('{"a":1}'))?.hash).not.toBe(fingerprint(tools('{"a":2}'))?.hash);
    expect(fingerprint(tools('{"a":1}'))?.hash).not.toBe(fingerprint(tools('{"a":1}', "grep"))?.hash);
  });

  it("falls back to normalized text and skips empty responses", () => {
    expect(fingerprint({ ...emptyTurn(), text: "try  again\n" })?.hash).toBe(fingerprint({ ...emptyTurn(), text: "try again" })?.hash);
    expect(fingerprint(emptyTurn())).toBeNull();
  });

  it("counts only consecutive repeats", () => {
    const t = new LoopTracker(10);
    for (const h of ["a", "a", "b", "b", "b"]) t.record(h);
    expect(t.streak()).toBe(3);
    t.record(null);
    expect(t.streak()).toBe(0);
  });
});

describe("breakers", () => {
  it("trips on burn rate, stays tripped until reset, and starts fresh after idling", () => {
    let now = 0;
    const cfg = parseConfig({ breakers: { spend: { maxSessionSpendUsd: 100, maxBurnRatePerMinUsd: 0.1 } } });
    const b = new Breakers(cfg.breakers, 30 * 60_000, () => now);
    b.record("s", 0.06, null, true);
    now = 10_000;
    expect(b.admit("s").allowed).toBe(true);
    b.record("s", 0.05, null, true);
    const blocked = b.admit("s");
    expect(blocked).toMatchObject({ allowed: false, newlyTripped: true, trip: { kind: "burn_rate" } });
    now = 80_000;
    expect(b.admit("s").allowed).toBe(false);
    b.reset("s");
    expect(b.admit("s").allowed).toBe(true);
    const id = b.session("s").id;
    now += 31 * 60_000;
    expect(b.session("s").id).not.toBe(id);
  });
});

describe("sse parser", () => {
  it("handles events split across chunks and CRLF line endings", () => {
    const p = new SseParser();
    const parts = ["event: a\nda", 'ta: {"x":1}\n', "\ndata: two\r\n\r\n", "data: tail"];
    const events = parts.flatMap((c) => p.push(c)).concat(p.flush());
    expect(events.map((e) => [e.event, e.data])).toEqual([["a", '{"x":1}'], [null, "two"], [null, "tail"]]);
    expect(events.map((e) => e.raw).join("")).toBe(parts.join(""));
  });
});

describe("config", () => {
  it("keeps loopcap.config.yaml in step with the built-in defaults", () => {
    expect(loadConfig("loopcap.config.yaml")).toEqual(parseConfig({}));
  });
});

describe("storage path", () => {
  it("defaults to the home directory and expands ~", async () => {
    const { homedir } = await import("node:os");
    expect(parseConfig({}).storage.path).toBe(`${homedir()}/.loopcap/loopcap.db`);
    expect(parseConfig({ storage: { path: "data/x.db" } }).storage.path).toBe("data/x.db");
  });
});
