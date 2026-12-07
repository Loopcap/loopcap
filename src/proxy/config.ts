import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

/** Expands a leading "~" to the home directory. Other relative paths stay relative to the working directory. */
export function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

const port = z.number().int().min(0).max(65535);

const ConfigSchema = z.object({
  server: z.object({
    host: z.string().default("127.0.0.1"),
    proxyPort: port.default(4000),
    dashboardPort: port.default(4001),
    /** Extra hostnames the dashboard answers to, e.g. a Docker service name. */
    allowedHosts: z.array(z.string().min(1)).default([]),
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
      /** See LoopMode in src/types/events.ts. */
      mode: z.enum(["nudge", "stop", "nudge-only"]).default("nudge"),
      /** In "nudge" mode: block once the identical call has repeated this many times. */
      stopAfter: z.number().int().min(3).default(5),
      ignoreArgKeys: z.array(z.string()).default(["description"]),
    }).prefault({}).refine((l) => l.mode !== "nudge" || l.stopAfter > l.identicalLoopThreshold, {
      message: "breakers.loop.stopAfter must be greater than identicalLoopThreshold",
      path: ["stopAfter"],
    }),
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
    // In the home directory by default, so running LoopCap never clutters a project folder.
    path: z.string().min(1).default("~/.loopcap/loopcap.db").transform(expandHome),
  }).prefault({}),
  pricing: z.object({
    file: z.string().nullable().default(null),
  }).prefault({}),
  /** LoopCap Teams: off unless url is set. Sends usage totals only, never prompts or keys. */
  teams: z.object({
    url: z.url().nullable().default(null),
    /** Environment variable holding the team ingest token. */
    tokenEnv: z.string().min(1).default("LOOPCAP_TEAM_TOKEN"),
    /** Who is spending; defaults to the operating-system user name. */
    member: z.string().min(1).max(100).nullable().default(null),
    project: z.string().min(1).max(100).nullable().default(null),
    flushSeconds: z.number().positive().default(5),
    policySeconds: z.number().positive().default(60),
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
