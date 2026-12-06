import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import type { Config } from "../proxy/config.js";
import type { Engine } from "../proxy/engine.js";
import type { ControlRequest, DashboardMessage, LoopCapEvent } from "../types/events.js";

const SNAPSHOT_MS = 2_000;
const PING_MS = 15_000;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".woff2": "font/woff2", ".map": "application/json", ".txt": "text/plain; charset=utf-8",
};

const MISSING_PAGE = `<!doctype html><meta charset="utf-8"><title>LoopCap</title>
<body style="font-family:system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem">
<h1>LoopCap dashboard not built</h1><p>Run <code>npm run build:web</code>, then reload this page.</p>
<p>The API is live at <a href="/api/state">/api/state</a>.</p></body>`;

/** Finds the built dashboard: from source (src/dashboard) or from the bundled CLI (dist/cli). */
export function findWebDir(): string | null {
  for (const rel of ["../../dist/web", "../web"]) {
    const dir = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(join(dir, "index.html"))) return dir;
  }
  return null;
}

export interface DashboardOptions {
  config: Config;
  engine: Engine;
  /** Override the static directory (tests). */
  webDir?: string | null;
}

export function createDashboardApp({ config, engine, webDir }: DashboardOptions): Hono {
  const port = config.server.dashboardPort;
  const allowed = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`]);
  const dir = webDir === undefined ? findWebDir() : webDir;
  // DNS rebinding defence: a malicious site can point its own hostname at 127.0.0.1,
  // making the browser treat this server as same-origin. Only answer to local names.
  // Ports don't matter here: a rebinding attack always arrives under the attacker's hostname.
  const hosts = new Set(["localhost", "127.0.0.1", "[::1]", config.server.host, ...config.server.allowedHosts].map((h) => h.toLowerCase()));
  const app = new Hono();
  app.use("*", async (c, next) => {
    // The Node adapter builds the request URL from the Host header.
    if (!hosts.has(new URL(c.req.url).hostname.toLowerCase())) return c.text("Forbidden host", 403);
    await next();
  });

  app.get("/api/state", (c) => c.json(engine.snapshot()));

  app.get("/api/events", (c) => {
    const enc = new TextEncoder();
    let cleanup = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (text: string) => {
          try {
            controller.enqueue(enc.encode(text));
          } catch {
            cleanup();
          }
        };
        const send = (m: DashboardMessage) => write(`data: ${JSON.stringify(m)}\n\n`);
        const snapshot = () => send({ type: "snapshot", snapshot: engine.snapshot() });
        snapshot();
        const unsubscribe = engine.bus.subscribe((event: LoopCapEvent) => {
          send({ type: "event", event });
          if (event.type === "trip" || event.type === "reset") snapshot();
        });
        const snapTimer = setInterval(snapshot, SNAPSHOT_MS);
        const pingTimer = setInterval(() => write(": ping\n\n"), PING_MS);
        snapTimer.unref();
        pingTimer.unref();
        cleanup = () => {
          unsubscribe();
          clearInterval(snapTimer);
          clearInterval(pingTimer);
        };
        c.req.raw.signal.addEventListener("abort", () => {
          cleanup();
          try { controller.close(); } catch { /* already closed */ }
        });
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" },
    });
  });

  const control = (action: "trip" | "reset") => async (c: import("hono").Context) => {
    const origin = c.req.header("origin");
    if (!origin || !allowed.has(origin)) return c.json({ error: "Forbidden origin" }, 403);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      return c.json({ error: "Content-Type must be application/json" }, 415);
    }
    let req: ControlRequest = {};
    const text = await c.req.text();
    if (text.trim()) {
      try {
        req = JSON.parse(text) as ControlRequest;
      } catch {
        return c.json({ error: "Invalid JSON" }, 400);
      }
    }
    if (req === null || typeof req !== "object" || (req.session !== undefined && typeof req.session !== "string")) {
      return c.json({ error: "session must be a string" }, 400);
    }
    const key = req.session ?? null;
    if (action === "trip") engine.trip(key);
    else engine.reset(key);
    return c.json(engine.snapshot());
  };
  app.post("/api/trip", control("trip"));
  app.post("/api/reset", control("reset"));

  app.get("*", (c) => {
    let path: string;
    try {
      path = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return c.text("Bad request", 400);
    }
    const rel = normalize(path).replace(/^[/\\]+/, "");
    if (!dir) return extname(rel) ? c.text("Not found", 404) : c.html(MISSING_PAGE);
    let file = join(dir, rel);
    const inside = file === dir || file.startsWith(dir + sep);
    if (!inside || !existsSync(file) || !statSync(file).isFile()) {
      // A missing file (anything with an extension) is a 404; other paths are app routes.
      if (extname(rel)) return c.text("Not found", 404);
      file = join(dir, "index.html");
    }
    const data = readFileSync(file);
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    return new Response(data, { headers: { "content-type": type, ...(file.includes(`${sep}assets${sep}`) ? { "cache-control": "public, max-age=31536000, immutable" } : {}) } });
  });
  return app;
}

export interface RunningDashboard {
  url: string;
  server: ServerType;
  close(): Promise<void>;
}

export async function startDashboard(config: Config, engine: Engine): Promise<RunningDashboard> {
  const app = createDashboardApp({ config, engine });
  const server = await new Promise<ServerType>((resolve, reject) => {
    const s = serve({ fetch: app.fetch, hostname: config.server.host, port: config.server.dashboardPort }, () => resolve(s));
    s.once("error", reject);
  });
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      if ("closeAllConnections" in server) server.closeAllConnections();
    });
  return { url: engine.dashboardUrl, server, close };
}
