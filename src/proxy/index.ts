import { serve, type ServerType } from "@hono/node-server";
import type { Hono } from "hono";
import type { Config } from "./config.js";
import { Engine } from "./engine.js";
import { loadPricing } from "./pricing.js";
import { createProxyApp } from "./server.js";
import { Store } from "./store.js";

export { type Config, loadConfig, parseConfig } from "./config.js";
export { Engine } from "./engine.js";
export { usd } from "./breaker.js";
export type * from "../types/events.js";

export interface RunningProxy {
  engine: Engine;
  app: Hono;
  server: ServerType;
  close(): Promise<void>;
}

/** Starts the proxy on config.server.host:proxyPort. */
export async function startProxy(config: Config): Promise<RunningProxy> {
  const pricing = loadPricing(config.pricing.file);
  const store = new Store(config.storage.path);
  const engine = new Engine(config, pricing, store);
  const app = createProxyApp({ config, engine });

  const server = await new Promise<ServerType>((resolve, reject) => {
    const s = serve({ fetch: app.fetch, hostname: config.server.host, port: config.server.proxyPort }, () => resolve(s));
    s.once("error", reject);
  });

  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => {
        store.close();
        resolve();
      });
      // Open SSE streams would otherwise hold the server open.
      if ("closeAllConnections" in server) server.closeAllConnections();
    });

  return { engine, app, server, close };
}
