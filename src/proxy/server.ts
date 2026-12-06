import { Hono } from "hono";
import type { Config } from "./config.js";
import type { Engine } from "./engine.js";
import { intercept } from "./interceptor.js";
import { providers } from "./providers/index.js";
import { DEMO_HEADER, simulateUpstream } from "./simulator.js";
import { parseJson } from "./providers/shared.js";
import { emptyTurn, type ProviderName, type Turn } from "./types.js";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface ProxyOptions {
  config: Config;
  engine: Engine;
  /** Replaceable for tests. Defaults to the global fetch. */
  fetch?: FetchLike;
}

interface RequestBody {
  model?: unknown;
  stream?: unknown;
  stream_options?: { include_usage?: unknown } | null;
  tools?: unknown;
}

/**
 * Groups requests for loop detection by the tools they offer. An agent's main loop
 * always sends the same tool list; side requests (titles, summaries, checks) send
 * different tools or none, so they can't interrupt a streak. Anthropic tools have a
 * top-level name; OpenAI tools nest it under `function`.
 */
export function threadKey(body: RequestBody): string {
  if (!Array.isArray(body.tools)) return "";
  const names = body.tools.map((t: unknown) => {
    const tool = t as { name?: unknown; type?: unknown; function?: { name?: unknown } } | null;
    const name = tool?.name ?? tool?.function?.name ?? tool?.type;
    return typeof name === "string" ? name : "?";
  });
  return names.sort().join(",");
}

// Per-connection headers, plus accept-encoding so LoopCap can read the stream.
const DROP_FROM_REQUEST = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
  "transfer-encoding", "upgrade", "host", "content-length", "accept-encoding",
]);
// fetch has already decoded the body, so its encoding and length no longer apply.
const DROP_FROM_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length"]);

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The proxy on :4000. Metered routes go through the breakers; everything else is relayed as is. */
export function createProxyApp({ config, engine, fetch: send = (input, init) => fetch(input, init) }: ProxyOptions): Hono {
  const sessionHeader = config.sessions.header.toLowerCase();

  const upstreamUrl = (name: ProviderName, url: URL) =>
    config.upstreams[name].replace(/\/+$/, "") + url.pathname + url.search;

  const requestHeaders = (h: Headers) => {
    const out = new Headers();
    h.forEach((value, key) => {
      if (!DROP_FROM_REQUEST.has(key) && key !== sessionHeader && !key.startsWith("x-loopcap-")) out.append(key, value);
    });
    return out;
  };

  const responseHeaders = (h: Headers) => {
    const out = new Headers();
    h.forEach((value, key) => {
      if (!DROP_FROM_RESPONSE.has(key)) out.append(key, value);
    });
    return out;
  };

  const unreachable = (name: ProviderName, err: unknown) =>
    providers[name].errorResponse(502, `LoopCap could not reach ${config.upstreams[name]}: ${errorText(err)}`);

  async function relay(req: Request, name: ProviderName, body?: string): Promise<Response> {
    const payload = body ?? (req.method === "GET" || req.method === "HEAD" ? null : await req.arrayBuffer());
    try {
      const res = await send(upstreamUrl(name, new URL(req.url)), {
        method: req.method, headers: requestHeaders(req.headers), body: payload, signal: req.signal, redirect: "manual",
      });
      return new Response(res.body, { status: res.status, headers: responseHeaders(res.headers) });
    } catch (err) {
      return unreachable(name, err);
    }
  }

  async function handle(req: Request, name: ProviderName): Promise<Response> {
    const provider = providers[name];
    const text = await req.text();
    const body = parseJson<RequestBody>(text);
    // Not a JSON object: let the provider reject it, unmetered.
    if (!body || typeof body !== "object" || Array.isArray(body)) return relay(req, name, text);

    const key = req.headers.get(sessionHeader) || "default";
    const model = typeof body.model === "string" ? body.model : "unknown";
    const stream = body.stream === true;
    const clientWantsUsage = body.stream_options?.include_usage === true;

    const thread = threadKey(body);
    const admission = engine.admit(key, name, model, thread);
    if (!admission.allowed) {
      return provider.tripResponse({
        model, stream, includeUsage: clientWantsUsage, kind: admission.trip.kind, message: engine.tripMessage(admission),
      });
    }

    // OpenAI only reports streaming usage when asked. Ask, then hide the extra chunk.
    const strip = name === "openai" && stream && !clientWantsUsage;
    const nudge = admission.nudge;
    let outbound = text;
    let nudgedAt = 0;
    if (strip || nudge) {
      // Re-parse so edits never touch the original object, then re-serialize once.
      const edited = JSON.parse(text) as Record<string, unknown> & RequestBody;
      if (strip) edited.stream_options = { ...(body.stream_options ?? {}), include_usage: true };
      if (nudge && provider.injectNudge(edited, engine.nudgeText(nudge))) {
        engine.nudged(admission, nudge, name, model);
        nudgedAt = nudge.streak;
      }
      outbound = JSON.stringify(edited);
    }

    const started = performance.now();
    const demo = req.headers.get(DEMO_HEADER) === "1" || req.headers.get(DEMO_HEADER) === "listens";
    let res: Response;
    try {
      // Demo requests are answered by the built-in simulator and never reach `send`.
      res = demo
        ? simulateUpstream(name, JSON.parse(outbound) as RequestBody, req.headers.get(DEMO_HEADER) === "listens", req.signal)
        : await send(upstreamUrl(name, new URL(req.url)), {
            method: "POST", headers: requestHeaders(req.headers), body: outbound, signal: req.signal, redirect: "manual",
          });
    } catch (err) {
      return unreachable(name, err);
    }

    const finish = (turn: Turn, complete: boolean) =>
      engine.complete({ key, provider: name, requestModel: model, thread, turn, status: res.status, latencyMs: performance.now() - started, complete });
    const headers = responseHeaders(res.headers);
    if (nudgedAt) headers.set("x-loopcap-nudged", String(nudgedAt));

    const isSse = res.headers.get("content-type")?.includes("text/event-stream") ?? false;
    if (res.ok && isSse && res.body) {
      return new Response(res.body.pipeThrough(intercept(provider, { strip }, finish)), { status: res.status, headers });
    }

    const out = await res.text();
    const parsed = res.ok ? parseJson<unknown>(out) : null;
    finish(parsed ? provider.fromJson(parsed) : emptyTurn(), true);
    return new Response(out, { status: res.status, headers });
  }

  // Unmetered paths go to OpenAI only when nothing marks them as Anthropic, so an
  // Anthropic credential is never sent to OpenAI. OpenAI SDKs only call /v1/... here.
  const detect = (req: Request): ProviderName => {
    const path = new URL(req.url).pathname;
    const h = req.headers;
    const anthropic = !path.startsWith("/v1/") || path.startsWith("/v1/messages") ||
      h.has("anthropic-version") || h.has("anthropic-beta") || h.has("x-api-key");
    return anthropic ? "anthropic" : "openai";
  };

  const app = new Hono();
  app.get("/_loopcap/health", (c) => c.json({ ok: true }));
  app.post("/v1/messages", (c) => handle(c.req.raw, "anthropic"));
  app.post("/v1/chat/completions", (c) => handle(c.req.raw, "openai"));
  app.all("*", (c) => relay(c.req.raw, detect(c.req.raw)));
  return app;
}
