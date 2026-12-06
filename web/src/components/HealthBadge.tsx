import type { Health, TripReason } from "../../../src/types/events";
import { time } from "../format";

const STYLE: Record<Health, string> = {
  HEALTHY: "bg-emerald-100 text-emerald-900 border-emerald-600 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-500",
  WARNING: "bg-amber-100 text-amber-900 border-amber-600 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-500",
  TRIPPED: "bg-red-100 text-red-900 border-red-600 dark:bg-red-950 dark:text-red-200 dark:border-red-500",
};
const ICON: Record<Health, string> = { HEALTHY: "✓", WARNING: "!", TRIPPED: "■" };

interface Props {
  health: Health;
  trip: TripReason | null;
  globalTrip: TripReason | null;
}

export function HealthBadge({ health, trip, globalTrip }: Props) {
  const shown = globalTrip ?? trip;
  const isGlobal = globalTrip !== null;
  const h: Health = isGlobal ? "TRIPPED" : health;
  return (
    <section aria-label="Circuit health" className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <div role="status" aria-live="polite" className={`inline-flex items-center gap-2 rounded border-2 px-3 py-1.5 text-lg font-bold ${STYLE[h]}`}>
        <span aria-hidden>{ICON[h]}</span>
        {h}
      </div>
      {isGlobal && (
        <p className="mt-2 text-sm font-semibold text-red-700 dark:text-red-300">Global kill switch: all sessions blocked</p>
      )}
      {h === "TRIPPED" && shown && (
        <p className="mt-2 text-sm">
          <span className="font-mono text-xs uppercase text-slate-500 dark:text-slate-400">{shown.kind}</span>{" "}
          {shown.detail}{" "}
          <span className="text-slate-500 dark:text-slate-400">at {time(shown.at)}</span>
        </p>
      )}
    </section>
  );
}
