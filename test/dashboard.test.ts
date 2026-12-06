import { describe, expect, it } from "vitest";
import { createDashboardApp } from "../src/dashboard/server.js";
import { parseConfig } from "../src/proxy/config.js";
import { Engine } from "../src/proxy/engine.js";
import { loadPricing } from "../src/proxy/pricing.js";
import { createProxyApp } from "../src/proxy/server.js";
import { SseParser } from "../src/proxy/sse.js";
import type { DashboardMessage, DashboardSnapshot, LoopCapEvent } from "../src/types/events.js";

// These tests cover blocking; nudges are covered in nudge.test.ts.
function setup() {
  const config = parseConfig({ breakers: { loop: { mode: "stop" } } });
  const engine = new Engine(config, loadPricing());
  let upstreamCalls = 0;
  const proxy = createProxyApp({ config, engine, fetch: async () => { upstreamCalls++; throw new Error("network is off"); } });
  const dash = createDashboardApp({ config, engine, webDir: null });
  const demo = (session = "s") =>
    proxy.request("/v1/messages", {
      method: "POST",
      headers: { "x-loopcap-demo": "1", "x-loopcap-session": session, "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", stream: true, messages: [] }),
    });
  return { engine, dash, demo, calls: () => upstreamCalls };
}

const ORIGIN = "http://localhost:4001";
const post = (path: string, headers: Record<string, string>, body = "{}") =>
  ({ path, init: { method: "POST", headers, body } });

describe("demo header", () => {
  it("never calls upstream and trips on the 4th request with a LoopDiff", async () => {
    const { engine, demo, calls } = setup();
    const events: LoopCapEvent[] = [];
    engine.bus.subscribe((e) => events.push(e));
    for (let i = 0; i < 3; i++) {
      const res = await demo();
      expect(res.headers.get("x-loopcap-tripped")).toBeNull();
      await res.text();
    }
    const blocked = await demo();
    expect(blocked.headers.get("x-loopcap-tripped")).toBe("loop");
    expect(calls()).toBe(0);

    const trip = events.find((e) => e.type === "trip");
    expect(trip?.type === "trip" && trip.loop).toMatchObject({ repeats: 3, before: null });
    if (trip?.type === "trip") {
      expect(trip.loop?.turns).toHaveLength(3);
      expect(trip.loop?.turns[0]?.preview).toContain('bash({"command":"npm test"})');
    }
    const turns = events.filter((e) => e.type === "turn");
    expect(turns[0]).toMatchObject({ priced: true });
    expect(turns[0]?.type === "turn" && turns[0].costUsd).toBeGreaterThan(0.1);
  });

  it("includes the turn before the loop as `before`, and manual trips have no loop", async () => {
    const { engine } = setup();
    const events: LoopCapEvent[] = [];
    engine.bus.subscribe((e) => events.push(e));
    const done = (text: string, args: string) =>
      engine.complete({
        key: "k", provider: "anthropic", requestModel: "claude-sonnet-5-5", status: 200, latencyMs: 1, complete: true,
        turn: { model: "claude-sonnet-5-5", usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, webSearchRequests: 0 }, toolCalls: [{ name: text, args }], text: "", stopReason: "tool_use" },
      });
    done("read", "{}");
    for (let i = 0; i < 3; i++) done("bash", '{"c":1}');
    engine.admit("k", "anthropic", "claude-sonnet-5-5");
    const trip = events.find((e) => e.type === "trip");
    expect(trip?.type === "trip" && trip.loop?.before?.preview).toBe("read({})");
    engine.trip("k");
    const manual = events.filter((e) => e.type === "trip").at(-1);
    expect(manual?.type === "trip" && manual.loop).toBeNull();
  });
});

describe("snapshot", () => {
  it("fills every field", async () => {
    const { engine, demo } = setup();
    await (await demo("a")).text();
    const snap = engine.snapshot();
    expect(snap.limits).toEqual({ maxSessionSpendUsd: 2, maxBurnRatePerMinUsd: 0.75, identicalLoopThreshold: 3, loopMode: "stop", stopAfter: 3, warnAtFraction: 0.8 });
    expect(snap.globalTrip).toBeNull();
    expect(snap.recent.some((e) => e.type === "turn")).toBe(true);
    const s = snap.sessions[0];
    expect(s?.key).toBe("a");
    expect(s?.turns).toBe(1);
    expect(s?.streak).toBe(1);
    expect(s?.spentUsd).toBeGreaterThan(0.1);
    expect(s?.burnRateUsdPerMin).toBeCloseTo(s?.spentUsd ?? 0, 10);
    expect(s?.tokensPerSec).toBeCloseTo((62_000 + 2_800) / 60, 5);
    expect(s?.health).toBe("HEALTHY");
    expect(s?.trip).toBeNull();
  });
});

describe("dashboard API", () => {
  it("serves state and a placeholder page", async () => {
    const { dash } = setup();
    const state = (await (await dash.request("/api/state")).json()) as DashboardSnapshot;
    expect(state.sessions).toEqual([]);
    expect(await (await dash.request("/")).text()).toContain("npm run build:web");
  });

  it("checks Origin and content-type", async () => {
    const { dash } = setup();
    const json = { "content-type": "application/json" };
    for (const origin of [undefined, "http://evil.example", "http://localhost:4000"]) {
      const p = post("/api/trip", { ...json, ...(origin ? { origin } : {}) });
      expect((await dash.request(p.path, p.init)).status).toBe(403);
    }
    const p = post("/api/trip", { origin: ORIGIN, "content-type": "text/plain" });
    expect((await dash.request(p.path, p.init)).status).toBe(415);
  });

  it("trips and resets, per session and globally", async () => {
    const { dash, engine, demo } = setup();
    await (await demo("a")).text();
    const headers = { origin: "http://127.0.0.1:4001", "content-type": "application/json" };
    const tripped = (await (await dash.request("/api/trip", { method: "POST", headers, body: JSON.stringify({ session: "a" }) })).json()) as DashboardSnapshot;
    expect(tripped.sessions[0]?.health).toBe("TRIPPED");
    expect((await demo("a")).headers.get("x-loopcap-tripped")).toBe("manual");
    const reset = (await (await dash.request("/api/reset", { method: "POST", headers, body: JSON.stringify({ session: "a" }) })).json()) as DashboardSnapshot;
    expect(reset.sessions[0]?.health).toBe("HEALTHY");

    const all = (await (await dash.request("/api/trip", { method: "POST", headers, body: "{}" })).json()) as DashboardSnapshot;
    expect(all.globalTrip?.kind).toBe("manual");
    await dash.request("/api/reset", { method: "POST", headers, body: "{}" });
    expect(engine.snapshot().globalTrip).toBeNull();
  });

  it("streams unnamed SSE: snapshot, events, snapshot after trip, periodic snapshots", async () => {
    const { dash, engine } = setup();
    const res = await dash.request("/api/events");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const parser = new SseParser();
    const messages: DashboardMessage[] = [];
    const read = async (n: number) => {
      while (messages.length < n) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const e of parser.push(dec.decode(value))) {
          expect(e.event).toBeNull();
          messages.push(JSON.parse(e.data) as DashboardMessage);
        }
      }
    };
    await read(1);
    expect(messages[0]?.type).toBe("snapshot");
    engine.trip("x");
    await read(3);
    expect(messages.slice(1).map((m) => m.type)).toEqual(["event", "snapshot"]);
    await read(4); // periodic snapshot, about 2 s later
    expect(messages[3]?.type).toBe("snapshot");
    await reader.cancel();
  }, 10_000);
});

describe("dashboard host check", () => {
  it("refuses requests whose Host is not a local name (DNS rebinding)", async () => {
    const { createDashboardApp } = await import("../src/dashboard/server.js");
    const { Engine } = await import("../src/proxy/engine.js");
    const { loadPricing } = await import("../src/proxy/pricing.js");
    const { parseConfig } = await import("../src/proxy/config.js");
    const config = parseConfig({});
    const app = createDashboardApp({ config, engine: new Engine(config, loadPricing()) });
    expect((await app.request("http://evil.example:4001/api/state", { headers: { host: "evil.example:4001" } })).status).toBe(403);
    expect((await app.request("http://localhost:4001/api/state", { headers: { host: "localhost:4001" } })).status).toBe(200);
    expect((await app.request("http://127.0.0.1:4001/api/state", { headers: { host: "127.0.0.1:4001" } })).status).toBe(200);
  });
});

describe("dashboard static files", () => {
  it("404s missing files but falls back to the app for routes", async () => {
    const { createDashboardApp } = await import("../src/dashboard/server.js");
    const { Engine } = await import("../src/proxy/engine.js");
    const { loadPricing } = await import("../src/proxy/pricing.js");
    const { parseConfig } = await import("../src/proxy/config.js");
    const config = parseConfig({});
    const app = createDashboardApp({ config, engine: new Engine(config, loadPricing()) });
    const route = await app.request("/sessions/x");
    const missing = await app.request("/assets/nope.js");
    const bad = await app.request("/%E0%A4%A");
    expect([route.status, missing.status, bad.status]).toEqual([200, 404, 400]);
  });
});
