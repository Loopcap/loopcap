import type { SseEvent } from "./types.js";

const BOUNDARY = /\r?\n\r?\n/g;

/**
 * Incremental Server-Sent Events parser. Feed it decoded text as it arrives;
 * it returns each event once its terminating blank line is seen.
 */
export class SseParser {
  private buffer = "";

  push(text: string): SseEvent[] {
    this.buffer += text;
    const events: SseEvent[] = [];
    let start = 0;
    BOUNDARY.lastIndex = 0;
    for (let m = BOUNDARY.exec(this.buffer); m; m = BOUNDARY.exec(this.buffer)) {
      events.push(parseEvent(this.buffer.slice(start, BOUNDARY.lastIndex)));
      start = BOUNDARY.lastIndex;
    }
    this.buffer = this.buffer.slice(start);
    return events;
  }

  /** Returns whatever is left when the stream ends without a final blank line. */
  flush(): SseEvent[] {
    const rest = this.buffer;
    this.buffer = "";
    return rest ? [parseEvent(rest)] : [];
  }
}

function parseEvent(raw: string): SseEvent {
  let event: string | null = null;
  const data: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return { event, data: data.join("\n"), raw };
}

/** Formats one SSE event. */
export function formatSse(event: string | null, data: unknown): string {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  return `${event ? `event: ${event}\n` : ""}data: ${payload}\n\n`;
}
