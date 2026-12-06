#!/usr/bin/env node
import { parseArgs } from "node:util";

const USAGE = `LoopCap: token spend meter and runaway loop circuit breaker

Usage:
  loopcap init [--force]                 Write loopcap.config.yaml here
  loopcap start [--config <path>]        Start the proxy and dashboard
  loopcap demo [--keep-open] [--config <path>]
                                         Trip the breaker with a simulated agent loop
`;

async function main(): Promise<number> {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 24) {
    console.error(`LoopCap needs Node.js 24 or newer (built-in node:sqlite). You are on ${process.versions.node}.\nUpgrade from https://nodejs.org and run it again.`);
    return 1;
  }
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      force: { type: "boolean", default: false },
      config: { type: "string" },
      "keep-open": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    return command || values.help ? 0 : 1;
  }
  const commands = await import("./commands.js");
  switch (command) {
    case "init":
      return commands.init(values.force);
    case "start":
      return commands.start(values.config);
    case "demo":
      return commands.demo(values.config, values["keep-open"]);
    default:
      console.error(`Unknown command "${command}".\n\n${USAGE}`);
      return 1;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  },
);
