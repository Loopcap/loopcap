import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/proxy/config.js";
import { Engine } from "../src/proxy/engine.js";
import { loadPricing } from "../src/proxy/pricing.js";
import { createProxyApp } from "../src/proxy/server.js";
import { TeamClient, toTeamEvent } from "../src/teams/client.js";
import type { IngestBatch, TeamPolicy } from "../src/types/teams.js";

const TOKEN = "lct_ingest_test";

/** A stand-in for a LoopCap Teams server: stores batches and serves a settable policy. */
function fakeTeams() {
  const batches: IngestBatch[] = [];
  const raw: string[] = [];
  let policy: TeamPolicy = { breakers: {}, budget: { exceeded: null, memberSpentUsd: 0, memberLimitUsd: null, teamSpentUsd: 0, teamLimitUsd: null } };
  let status = 200;
  let down = false;
  const app = new Hono();
  app.use("*", async (c, next) => (c.req.header("authorization") === `Bearer ${TOKEN}` ? next() : c.json({ error: "denied" }, 401)));
  app.post("/v1/ingest", async (c) => {
    if (status !== 200) return c.json({ error: "nope" }, status as 400);
    const text = await c.req.text();
    raw.push(text);
    batches.push(JSON.parse(text) as IngestBatch);
    return c.json({ ok: true });
  });
  app.get("/v1/policy", (c) => c.json(policy));
  const fetch = async (url: string, init: RequestInit) => {
    if (down) throw new Error("connect ECONNREFUSED");
    return app.request(url.replace("https://teams.example", ""), init);
  };
  return {
    fetch, batches, raw,
    setPolicy: (p: Partial<TeamPolicy> & { exceeded?: TeamPolicy["budget"]["exceeded"] }) => {
      policy = { breakers: p.breakers ?? {}, budget: { ...policy.budget, exceeded: p.exceeded ?? null } };
    },
    setStatus: (s: number) => { status = s; },
    setDown: (d: boolean) => { down = d; },
  };
}

function setup() {
  const teams = fakeTeams();
  const config = parseConfig({});
  const engine = new Engine(config, loadPricing());
  const proxy = createProxyApp({
    config, engine,
    fetch: async () => Response.json({ id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-5", stop_reason: "end_turn",
      content: [{ type: "text", text: "secret answer text" }], usage: { input_tokens: 100_000, output_tokens: 1000 } }),
  });
  const ask = () => proxy.request("/v1/messages", { method: "POST", body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "secret prompt" }] }) });
  const client = new TeamClient(engine, config, {
    url: "https://teams.example", token: TOKEN, member: "ann", project: "web", client: "loopcap/test", flushMs: 1e9, policyMs: 1e9, fetch: teams.fetch,
  });
  return { teams, config, engine, ask, client };
}

describe("Teams client", () => {
  it("reports usage without prompts or responses, and retries when the server is down", async () => {
    const { teams, ask, client } = setup();
    client.start();
    await (await ask()).text();
    teams.setDown(true);
    await client.flush();
    expect(client.pending).toBe(1);
    expect(client.lastError).toContain("ECONNREFUSED");
    teams.setDown(false);
    await (await ask()).text();
    await client.stop();
    expect(client.pending).toBe(0);
    const events = teams.batches.flatMap((b) => b.events);
    expect(events.map((e) => e.type)).toEqual(["turn", "turn"]);
    expect(teams.batches[0]).toMatchObject({ member: "ann", project: "web", client: "loopcap/test" });
    // 100k input at $2 + 1k output at $10 per MTok.
    expect(events[0]).toMatchObject({ type: "turn", costUsd: expect.closeTo(0.21, 10), inputTokens: 100_000 });
    expect(teams.raw.join()).not.toMatch(/secret/);
  });

  it("drops a batch the server rejects as invalid, rather than retrying it forever", async () => {
    const { teams, ask, client } = setup();
    client.start();
    await (await ask()).text();
    teams.setStatus(400);
    await client.flush();
    expect(client.pending).toBe(0);
    expect(client.dropped).toBe(1);
    await client.stop();
  });

  it("applies team breaker overrides, and restores local settings when they are removed", async () => {
    const { teams, config, client } = setup();
    client.start();
    teams.setPolicy({ breakers: { maxSessionSpendUsd: 0.5, loopMode: "stop", identicalLoopThreshold: 4 } });
    await client.syncPolicy();
    expect(config.breakers.spend.maxSessionSpendUsd).toBe(0.5);
    expect(config.breakers.loop).toMatchObject({ mode: "stop", identicalLoopThreshold: 4 });

    // An inconsistent loop override (blocking before warning) is ignored as a whole.
    teams.setPolicy({ breakers: { identicalLoopThreshold: 6, stopAfter: 5 } });
    await client.syncPolicy();
    expect(config.breakers.loop).toMatchObject({ mode: "nudge", identicalLoopThreshold: 3, stopAfter: 5 });

    teams.setPolicy({});
    await client.syncPolicy();
    expect(config.breakers.spend.maxSessionSpendUsd).toBe(2);
    await client.stop();
  });

  it("blocks every request while a team budget is used up, and lifts the block when it is raised", async () => {
    const { teams, engine, ask, client } = setup();
    client.start();
    teams.setPolicy({ exceeded: { scope: "member", limitUsd: 1, spentUsd: 1.2 } });
    await client.syncPolicy();
    const blocked = await ask();
    expect(blocked.headers.get("x-loopcap-tripped")).toBe("team_budget");
    expect(JSON.stringify(await blocked.json())).toContain("your monthly budget of $1.00 is used up ($1.20 spent). Ask your LoopCap Teams admin to raise the budget.");

    teams.setPolicy({});
    await client.syncPolicy();
    expect(engine.breakers.global).toBeNull();
    expect((await ask()).headers.get("x-loopcap-tripped")).toBeNull();
    await client.stop();
    // The block itself is reported, but not as a saving.
    const blockedEvents = teams.batches.flatMap((b) => b.events).filter((e) => e.type === "blocked");
    expect(blockedEvents).toEqual([expect.objectContaining({ tripKind: "team_budget", savedUsd: 0 })]);
  });

  it("strips previews, fingerprints and text from events", () => {
    const turn = toTeamEvent({
      type: "turn", at: 1, id: "i", session: "s", provider: "anthropic", model: "m", status: 200, complete: true, latencyMs: 1,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWrite5mTokens: 2, cacheWrite1hTokens: 3, webSearchRequests: 0 },
      costUsd: 0.1, priced: true, fingerprint: "abc123", preview: "Bash(secret)", streak: 1, health: "HEALTHY", sessionSpentUsd: 0.1,
    });
    expect(JSON.stringify(turn)).not.toMatch(/secret|abc123|fingerprint|preview/);
    expect(turn).toMatchObject({ cacheWriteTokens: 5 });
    expect(toTeamEvent({ type: "trip", at: 1, session: null, trip: { kind: "team_budget", detail: "x", at: 1 }, loop: null })).toBeNull();
    expect(toTeamEvent({ type: "warning", at: 1, message: "x" })).toBeNull();
  });
});
