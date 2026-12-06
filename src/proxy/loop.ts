import { createHash } from "node:crypto";
import type { Turn } from "./types.js";

export interface Fingerprint {
  hash: string;
  kind: "tools" | "text";
  /** Readable form of what was hashed, truncated, for the dashboard. */
  preview: string;
}

const PREVIEW_CHARS = 500;

/**
 * Identifies what a response asked for. Tool calls are compared by name and
 * arguments (key order, whitespace and call ids ignored). A response with no
 * tool calls is compared by its text. Returns null for an empty response.
 */
export function fingerprint(turn: Turn, ignoreArgKeys: readonly string[] = []): Fingerprint | null {
  let kind: Fingerprint["kind"];
  let canonical: string;
  if (turn.toolCalls.length > 0) {
    kind = "tools";
    canonical = turn.toolCalls.map((c) => `${c.name}(${canonicalArgs(c.args, ignoreArgKeys)})`).join("\n");
  } else {
    kind = "text";
    canonical = turn.text.replace(/\s+/g, " ").trim();
    if (!canonical) return null;
  }
  const hash = createHash("sha256").update(`${kind}\0${canonical}`).digest("hex").slice(0, 16);
  const preview = canonical.length > PREVIEW_CHARS ? `${canonical.slice(0, PREVIEW_CHARS - 1)}…` : canonical;
  return { hash, kind, preview };
}

function canonicalArgs(args: string, ignore: readonly string[]): string {
  if (!args.trim()) return "{}";
  try {
    const v: unknown = JSON.parse(args);
    // Free-text fields such as Claude Code's Bash "description" vary between identical calls.
    if (ignore.length && v !== null && typeof v === "object" && !Array.isArray(v)) {
      const obj = { ...(v as Record<string, unknown>) };
      for (const k of ignore) delete obj[k];
      return stableStringify(obj);
    }
    return stableStringify(v);
  } catch {
    return args.trim();
  }
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const obj = v as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** Sliding window of recent response fingerprints for one session. */
export class LoopTracker {
  private window: (string | null)[] = [];

  constructor(private readonly size: number) {}

  record(hash: string | null): void {
    this.window.push(hash);
    if (this.window.length > this.size) this.window.shift();
  }

  /** How many of the most recent responses in a row share a fingerprint. */
  streak(): number {
    const last = this.window.at(-1);
    if (!last) return 0;
    let n = 0;
    for (let i = this.window.length - 1; i >= 0 && this.window[i] === last; i--) n++;
    return n;
  }

  clear(): void {
    this.window = [];
  }
}
