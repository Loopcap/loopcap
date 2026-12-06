import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startDashboard, type RunningDashboard } from "../dashboard/server.js";
import { type Config, loadConfig } from "../proxy/config.js";
import { startProxy, type RunningProxy } from "../proxy/index.js";
import { costOf, loadPricing } from "../proxy/pricing.js";
import { providers } from "../proxy/providers/index.js";
import { SseParser } from "../proxy/sse.js";
import { usd } from "../proxy/breaker.js";
import type { LoopCapEvent } from "../types/events.js";

// Two levels up from both src/cli and dist/cli is the package root.
const TEMPLATE = fileURLToPath(new URL("../../loopcap.config.yaml", import.meta.url));

export function init(force: boolean): number {
  const target = "loopcap.config.yaml";
  if (existsSync(target) && !force) {
    console.error(`${target} already exists. Use --force to overwrite it.`);
    return 1;
  }
  writeFileSync(target, readFileSync(TEMPLATE, "utf8"));
  console.log(`Wrote ${target}.`);
  return 0;
}

interface Running {
  proxy: RunningProxy;
  dashboard: RunningDashboard;
  close(): Promise<void>;
}

async function launch(config: Config): Promise<Running> {
  let proxy: RunningProxy | null = null;
  try {
    proxy = await startProxy(config);
    const dashboard = await startDashboard(config, proxy.engine);
    const p = proxy;
    return { proxy, dashboard, close: async () => { await dashboard.close(); await p.close(); } };
  } catch (err) {
    await proxy?.close();
    const e = err as NodeJS.ErrnoException;
    if (e.code === "EADDRINUSE") throw new Error(`A port is already in use (${e.message}). Stop the other process or change server.proxyPort / server.dashboardPort in loopcap.config.yaml.`);
    throw err;
  }
}

const waitForSignal = () =>
  new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });

const clock = (at: number) => new Date(at).toLocaleTimeString("en-GB");

/** Terminal ticker: one updating status line on a TTY, plain log lines otherwise. */
function ticker(run: Running): () => void {
  const engine = run.proxy.engine;
  const tty = process.stdout.isTTY === true;
  let last = "no requests yet";
  const status = () => {
    const snap = engine.snapshot();
    const s = [...snap.sessions].sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0];
    const health = snap.globalTrip ? "TRIPPED" : (s?.health ?? "HEALTHY");
    if (!s) return `${health}  waiting for requests`;
    return `${health}  spent ${usd(s.spentUsd)}  burn ${usd(s.burnRateUsdPerMin)}/min  ${s.tokensPerSec.toFixed(0)} tok/s  last: ${last}`;
  };
  const draw = () => { if (tty) process.stdout.write(`\r\x1b[K${status()}`); };
  const line = (text: string) => {
    if (tty) process.stdout.write("\r\x1b[K");
    console.log(text);
    draw();
  };
  const onEvent = (e: LoopCapEvent) => {
    const t = clock(e.at);
    switch (e.type) {
      case "turn":
        last = `${e.model} ${usd(e.costUsd)}`;
        if (!tty) line(`${t} turn ${e.model} ${usd(e.costUsd)} streak ${e.streak} session ${usd(e.sessionSpentUsd)} ${e.health}`);
        break;
      case "trip":
        line(`${t} TRIPPED [${e.trip.kind}] ${e.trip.detail}${e.session ? ` (${e.session})` : " (all sessions)"}`);
        break;
      case "blocked":
        if (!tty) line(`${t} blocked ${e.model} (~${usd(e.savedUsd)} saved)`);
        break;
      case "reset":
        line(`${t} reset ${e.session ?? "all sessions"}`);
        break;
      case "warning":
        line(`${t} warning: ${e.message}`);
        break;
    }
    draw();
  };
  const unsub = engine.bus.subscribe(onEvent);
  const timer = tty ? setInterval(draw, 1000) : null;
  timer?.unref();
  return () => {
    unsub();
    if (timer) clearInterval(timer);
    if (tty) process.stdout.write("\n");
  };
}

function printEndpoints(config: Config, run: Running): void {
  // In the official image, all-interfaces binding is expected; exposure is set by `docker run -p`.
  if (!process.env.LOOPCAP_CONTAINER && !["127.0.0.1", "localhost", "::1"].includes(config.server.host)) {
    console.warn(`Warning: listening on ${config.server.host}, not loopback. Other machines on your network may reach the proxy and dashboard.\n`);
  }
  console.log(`LoopCap is running.\n  Dashboard: ${run.dashboard.url}\n  Log: ${config.storage.path}\n\nPoint your agent at the proxy:\n  export ANTHROPIC_BASE_URL=http://localhost:${config.server.proxyPort}\n  export OPENAI_BASE_URL=http://localhost:${config.server.proxyPort}/v1\n`);
}

export async function start(configPath?: string): Promise<number> {
  const config = loadConfig(configPath);
  const run = await launch(config);
  printEndpoints(config, run);
  console.log("Press Ctrl-C to stop.\n");
  const stop = ticker(run);
  await waitForSignal();
  stop();
  console.log("Shutting down.");
  await run.close();
  return 0;
}

async function proxyAnswers(config: Config): Promise<boolean> {
  try {
    const res = await fetch(`http://${config.server.host}:${config.server.proxyPort}/_loopcap/health`, { signal: AbortSignal.timeout(800) });
    return res.ok && ((await res.json()) as { ok?: boolean }).ok === true;
  } catch {
    return false;
  }
}

export async function demo(configPath: string | undefined, keepOpen: boolean): Promise<number> {
  const config = loadConfig(configPath);
  let run: Running | null = null;
  let base = `http://${config.server.host}:${config.server.proxyPort}`;
  let dashboardUrl = `http://localhost:${config.server.dashboardPort}`;
  if (await proxyAnswers(config)) {
    console.log(`Using the LoopCap already running at ${base}.`);
  } else {
    // The demo is throwaway: keep its history out of the user's database.
    run = await launch({ ...config, storage: { path: ":memory:" } });
    dashboardUrl = run.dashboard.url;
    console.log(`Started LoopCap in-process. Dashboard: ${dashboardUrl}`);
  }

  const pricing = loadPricing(config.pricing.file);
  const session = `demo-${Date.now()}`;
  const deadline = AbortSignal.timeout(10_000);
  const limit = config.breakers.loop.identicalLoopThreshold;
  let tripped = false;
  try {
    console.log(`\nSimulated agent (session ${session}) repeating the same tool call:\n`);
    for (let n = 1; n <= limit + 3 && !tripped; n++) {
      const res = await fetch(`${base}/v1/messages`, {
        method: "POST", signal: deadline,
        headers: {
          "content-type": "application/json", "x-api-key": "sk-loopcap-demo", "anthropic-version": "2023-06-01",
          "x-loopcap-demo": "1", [config.sessions.header]: session,
        },
        body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 1024, stream: true, messages: [{ role: "user", content: "Run the tests and fix any failures." }] }),
      });
      const parser = new SseParser();
      const acc = providers.anthropic.accumulator();
      for (const e of [...parser.push(await res.text()), ...parser.flush()]) acc.push(e);
      const turn = acc.turn();
      if (res.headers.get("x-loopcap-tripped")) {
        tripped = true;
        console.log(`  request ${n}: BLOCKED by LoopCap (request never sent upstream)\n\n${turn.text}\n`);
      } else {
        const cost = costOf(pricing, turn.model ?? "", turn.usage).usd;
        console.log(`  request ${n}: ${turn.model} ${turn.toolCalls[0]?.name}(${turn.toolCalls[0]?.args})  cost ${usd(cost)}  streak ${n}/${limit}`);
      }
    }
  } catch (err) {
    console.error(`Demo failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (tripped) console.log(`Breaker tripped as expected. Dashboard: ${dashboardUrl}`);
  else console.error("The breaker never tripped.");
  if (keepOpen && run) {
    console.log("Dashboard kept open. Press Ctrl-C to stop.");
    await waitForSignal();
  }
  await run?.close();
  return tripped ? 0 : 1;
}
