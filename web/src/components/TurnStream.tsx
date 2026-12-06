import type { LoopCapEvent } from "../../../src/types/events";
import { ms, num, time, usd } from "../format";

const TH = "px-2 py-1.5 text-left font-medium";
const TD = "px-2 py-1.5 align-top";

function Row({ e }: { e: LoopCapEvent }) {
  switch (e.type) {
    case "turn": {
      const bad = e.status >= 400;
      const u = e.usage;
      return (
        <tr className="border-t border-slate-200 dark:border-slate-800">
          <td className={TD}>{time(e.at)}</td>
          <td className={TD}>{e.provider}</td>
          <td className={`${TD} font-mono`}>{e.model}</td>
          <td className={TD}>
            <span className={bad ? "font-semibold text-red-700 dark:text-red-300" : ""}>
              {bad ? "✕ " : ""}{e.status}
            </span>
            {!e.complete && <span className="ml-1 text-amber-700 dark:text-amber-300">(incomplete)</span>}
          </td>
          <td className={TD}>{ms(e.latencyMs)}</td>
          <td className={`${TD} font-mono`} title="in / out / cache read">
            {num(u.inputTokens)} / {num(u.outputTokens)} / {num(u.cacheReadTokens)}
          </td>
          <td className={`${TD} font-mono`}>
            {e.priced ? usd(e.costUsd) : (
              <span className="rounded border border-amber-600 px-1 text-xs text-amber-800 dark:text-amber-300">unpriced</span>
            )}
          </td>
          <td className={TD}>{e.streak > 1 ? `×${e.streak}` : e.streak}</td>
        </tr>
      );
    }
    case "blocked":
      return (
        <tr className="border-t border-red-300 bg-red-50 font-medium text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          <td className={TD}>{time(e.at)}</td>
          <td className={TD}>{e.provider}</td>
          <td className={`${TD} font-mono`}>{e.model}</td>
          <td className={TD} colSpan={3}>⛔ BLOCKED: {e.trip.detail}</td>
          <td className={TD}>saved {usd(e.savedUsd)}</td>
          <td className={TD} />
        </tr>
      );
    case "trip":
      return (
        <tr className="border-t border-red-400 bg-red-100 font-semibold text-red-900 dark:border-red-800 dark:bg-red-900/50 dark:text-red-100">
          <td className={TD}>{time(e.at)}</td>
          <td className={TD} colSpan={7}>
            ■ TRIPPED ({e.trip.kind}){e.session === null ? " [all sessions]" : ""}: {e.trip.detail}
          </td>
        </tr>
      );
    case "reset":
      return (
        <tr className="border-t border-slate-200 bg-slate-100 dark:border-slate-800 dark:bg-slate-800/60">
          <td className={TD}>{time(e.at)}</td>
          <td className={TD} colSpan={7}>↻ Reset {e.session === null ? "(all sessions)" : ""}</td>
        </tr>
      );
    case "nudge":
      return (
        <tr className="border-t border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          <td className={TD}>{time(e.at)}</td>
          <td className={TD}>{e.provider}</td>
          <td className={`${TD} font-mono`}>{e.model}</td>
          <td className={TD} colSpan={4}>
            ↪ Nudged the agent: same call {e.streak}x
            {e.stopAfter !== null ? `, blocks at ${e.stopAfter}` : ""}
            <div className="truncate font-mono text-xs opacity-80" title={e.preview}>{e.preview}</div>
          </td>
          <td className={TD}>×{e.streak}</td>
        </tr>
      );
    case "warning":
      return (
        <tr className="border-t border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          <td className={TD}>{time(e.at)}</td>
          <td className={TD} colSpan={7}>⚠ Warning: {e.message}</td>
        </tr>
      );
  }
}

export function TurnStream({ events }: { events: LoopCapEvent[] }) {
  const rows = [...events].reverse();
  return (
    <section aria-label="Live turn stream" className="rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      <h2 className="px-4 pt-3 text-sm font-semibold">Live turns</h2>
      {rows.length === 0 ? (
        <p className="p-4 text-sm text-slate-600 dark:text-slate-400">
          No traffic yet. Point your agent at http://localhost:4000 or run <code className="font-mono">loopcap demo</code>.
        </p>
      ) : (
        <div className="max-h-[28rem] overflow-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-slate-100 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              <tr>
                <th className={TH}>Time</th><th className={TH}>Provider</th><th className={TH}>Model</th>
                <th className={TH}>Status</th><th className={TH}>Latency</th>
                <th className={TH}>Tokens in/out/cache</th><th className={TH}>Cost</th><th className={TH}>Streak</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e, i) => <Row key={`${e.at}-${e.type}-${"id" in e ? e.id : i}`} e={e} />)}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
