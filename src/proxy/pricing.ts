import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ProviderName, Usage } from "./types.js";

const price = z.number().nonnegative();

/** USD per million tokens. Omitted cache rates fall back to standard multipliers. */
const Rates = z.object({
  input: price,
  output: price,
  cacheRead: price.optional(),
  cacheWrite5m: price.optional(),
  cacheWrite1h: price.optional(),
});

const ModelPrice = Rates.extend({
  provider: z.enum(["anthropic", "openai"]),
  /** Higher rates for requests whose whole prompt is above the threshold. */
  longContext: Rates.extend({ aboveInputTokens: z.number().int().positive() }).optional(),
});

const PricingFile = z.object({
  unit: z.literal("USD per million tokens"),
  verifiedAt: z.string(),
  sources: z.array(z.string()),
  anthropicWebSearchPerRequestUsd: price.default(0),
  models: z.record(z.string(), ModelPrice),
});

export type Pricing = z.infer<typeof PricingFile>;
type Rate = z.infer<typeof Rates>;

// Two levels up from both src/proxy/ and dist/cli/ is the package root.
const BUNDLED = fileURLToPath(new URL("../../pricing.json", import.meta.url));

function readPricing(path: string): Pricing {
  const result = PricingFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!result.success) throw new Error(`Invalid pricing file ${path}:\n${z.prettifyError(result.error)}`);
  return result.data;
}

/** Loads the bundled table, with models from `overrideFile` added or replaced. */
export function loadPricing(overrideFile?: string | null): Pricing {
  const pricing = readPricing(BUNDLED);
  if (!overrideFile) return pricing;
  const override = readPricing(overrideFile);
  return { ...override, models: { ...pricing.models, ...override.models } };
}

const SNAPSHOT_SUFFIX = /^(.+)-(\d{8}|\d{4}-\d{2}-\d{2})$/;

/**
 * Finds the pricing entry for a model ID: an exact match, or a dated snapshot
 * of a listed model (claude-opus-4-5-20251101, gpt-4o-2024-08-06). Any other
 * ID is unpriced, so a new model is never billed at an older model's rate.
 */
export function resolveModel(pricing: Pricing, model: string): string | null {
  if (pricing.models[model]) return model;
  const base = SNAPSHOT_SUFFIX.exec(model)?.[1];
  return base && pricing.models[base] ? base : null;
}

export interface Cost {
  usd: number;
  priced: boolean;
  /** The pricing entry used, or null if the model is not in the table. */
  pricedAs: string | null;
  provider: ProviderName | null;
}

export function costOf(pricing: Pricing, model: string, u: Usage): Cost {
  const key = resolveModel(pricing, model);
  const entry = key ? pricing.models[key] : undefined;
  if (!key || !entry) return { usd: 0, priced: false, pricedAs: null, provider: null };

  const prompt = u.inputTokens + u.cacheReadTokens + u.cacheWrite5mTokens + u.cacheWrite1hTokens;
  const lc = entry.longContext;
  const r: Rate = lc && prompt > lc.aboveInputTokens ? lc : entry;

  const perToken =
    u.inputTokens * r.input +
    u.outputTokens * r.output +
    u.cacheReadTokens * (r.cacheRead ?? r.input) +
    u.cacheWrite5mTokens * (r.cacheWrite5m ?? r.input * 1.25) +
    u.cacheWrite1hTokens * (r.cacheWrite1h ?? r.input * 2);
  const searches = entry.provider === "anthropic" ? u.webSearchRequests * pricing.anthropicWebSearchPerRequestUsd : 0;

  return { usd: perToken / 1_000_000 + searches, priced: true, pricedAs: key, provider: entry.provider };
}
