/** Parses JSON, returning null instead of throwing. */
export function parseJson<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

interface RespondOptions {
  stream: boolean;
  status?: number;
  /** Breaker kind, exposed to clients in the x-loopcap-tripped header. */
  tripped?: string;
}

export function respond(body: string, { stream, status = 200, tripped }: RespondOptions): Response {
  const headers = new Headers({
    "content-type": stream ? "text/event-stream; charset=utf-8" : "application/json",
    "cache-control": "no-cache",
  });
  if (tripped) headers.set("x-loopcap-tripped", tripped);
  return new Response(body, { status, headers });
}
