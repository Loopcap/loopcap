import { SseParser } from "./sse.js";
import type { Provider, Turn } from "./types.js";

export interface InterceptOptions {
  /** Drop OpenAI's usage-only chunk (LoopCap requested it; the client did not). */
  strip: boolean;
}

/**
 * Passes an SSE response through to the client while reading usage and tool
 * calls from it. Without `strip`, bytes are forwarded untouched the moment they
 * arrive. With `strip`, each event is forwarded as soon as it is complete.
 *
 * `onDone` runs once: with `complete: true` at the end of the stream, or with
 * `complete: false` if the client disconnects first.
 */
export function intercept(
  provider: Provider,
  { strip }: InterceptOptions,
  onDone: (turn: Turn, complete: boolean) => void,
): TransformStream<Uint8Array, Uint8Array> {
  const parser = new SseParser();
  const acc = provider.accumulator();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let finished = false;

  const finish = (complete: boolean) => {
    if (finished) return;
    finished = true;
    onDone(acc.turn(), complete);
  };

  const handle = (events: ReturnType<SseParser["push"]>, ctrl: TransformStreamDefaultController<Uint8Array>) => {
    for (const e of events) {
      acc.push(e);
      if (strip && !provider.isUsageOnlyChunk(e)) ctrl.enqueue(encoder.encode(e.raw));
    }
  };

  return new TransformStream({
    transform(chunk, ctrl) {
      if (!strip) ctrl.enqueue(chunk);
      handle(parser.push(decoder.decode(chunk, { stream: true })), ctrl);
    },
    flush(ctrl) {
      handle(parser.push(decoder.decode()), ctrl);
      handle(parser.flush(), ctrl);
      finish(true);
    },
    cancel() {
      finish(false);
    },
  });
}
