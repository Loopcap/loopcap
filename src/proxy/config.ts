import { existsSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

const port = z.number().int().min(0).max(65535);

const ConfigSchema = z.object({
  server: z.object({
    host: z.string().default("127.0.0.1"),
    proxyPort: port.default(4000),
    dashboardPort: port.default(4001),
  }).prefault({}),
  upstreams: z.object({
    anthropic: z.url().default("https://api.anthropic.com"),
    openai: z.url().default("https://api.openai.com"),
  }).prefault({}),
  breakers: z.object({
    loop: z.object({
      enabled: z.boolean().default(true),
      windowSize: z.number().int().min(2).default(10),
      identicalLoopThreshold: z.number().int().min(2).default(3),
      ignoreArgKeys: z.array(z.string()).default(["description"]),
    }).prefault({}),
    spend: z.object({
      enabled: z.boolean().default(true),
      maxSessionSpendUsd: z.number().positive().default(2),
      maxBurnRatePerMinUsd: z.number().positive().default(0.75),
      warnAtFraction: z.number().gt(0).max(1).default(0.8),
    }).prefault({}),
  }).prefault({}),
  sessions: z.object({
    header: z.string().min(1).default("x-loopcap-session"),
    idleTimeoutMinutes: z.number().positive().default(30),
  }).prefault({}),
  storage: z.object({
    path: z.string().min(1).default(".loopcap/loopcap.db"),
  }).prefault({}),
  pricing: z.object({
    file: z.string().nullable().default(null),
  }).prefault({}),
});

export type Config = z.infer<typeof ConfigSchema>;

/** Validates a config object, filling in defaults for anything missing. */
export function parseConfig(input: unknown, source = "config"): Config {
  const result = ConfigSchema.safeParse(input ?? {});
  if (!result.success) throw new Error(`Invalid ${source}:\n${z.prettifyError(result.error)}`);
  return result.data;
}

/** Reads a YAML config file. A missing file means all defaults. */
export function loadConfig(path = "loopcap.config.yaml"): Config {
  if (!existsSync(path)) return parseConfig({});
  return parseConfig(parse(readFileSync(path, "utf8")), path);
}
