import type { CircuitState, Limits } from "../../../src/types/events";
import { num, usd } from "../format";

function Bar({ label, value, max, warn, text }: { label: string; value: number; max: number; warn: number; text: string }) {
  const frac = max > 0 ? Math.min(1, value / max) : 0;
  const color = frac >= 1 ? "bg-red-600" : frac >= warn ? "bg-amber-500" : "bg-emerald-600";
  return (
    <div>
      <div className="mb-1 flex justify-between text-sm">
        <span>{label}</span>
        <span className="font-mono">{text}</span>
      </div>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={Math.min(value, max)}
        aria-valuetext={`${text} (${Math.round(frac * 100)}%)`}
        className="relative h-3 rounded bg-slate-200 dark:bg-slate-700"
      >
        <div className={`h-full rounded ${color}`} style={{ width: `${frac * 100}%` }} />
        <div
          className="absolute -top-1 h-5 w-0.5 bg-slate-900 dark:bg-slate-100"
          style={{ left: `${warn * 100}%` }}
          title={`Warn at ${Math.round(warn * 100)}%`}
        />
      </div>
      <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
        {Math.round(frac * 100)}% of limit, warn at {Math.round(warn * 100)}%
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-slate-500 dark:text-slate-400">{label}</dt>
      <dd className="font-mono text-lg">{value}</dd>
    </div>
  );
}

export function FuelGauge({ session, limits }: { session: CircuitState; limits: Limits }) {
  return (
    <section aria-label="Fuel gauge" className="space-y-4 rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <Bar
        label="Session spend"
        value={session.capSpendUsd}
        max={limits.maxSessionSpendUsd}
        warn={limits.warnAtFraction}
        text={`${usd(session.capSpendUsd)} / ${usd(limits.maxSessionSpendUsd)}`}
      />
      <Bar
        label="Burn rate per minute"
        value={session.burnRateUsdPerMin}
        max={limits.maxBurnRatePerMinUsd}
        warn={limits.warnAtFraction}
        text={`${usd(session.burnRateUsdPerMin)} / ${usd(limits.maxBurnRatePerMinUsd)}`}
      />
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Tokens/sec" value={session.tokensPerSec.toFixed(1)} />
        <Stat label="Est. savings" value={usd(session.savedUsd)} />
        <Stat label="Turns" value={num(session.turns)} />
        <Stat label="Blocked" value={num(session.blocked)} />
        <Stat label="Nudges" value={num(session.nudges)} />
        {/* Repeats of the same call, out of the count at which LoopCap blocks it. */}
        <Stat label="Streak" value={limits.stopAfter === null ? String(session.streak) : `${session.streak} / ${limits.stopAfter}`} />
      </dl>
    </section>
  );
}
