import type { LoopDiff } from "../../../src/types/events";
import { time } from "../format";

function Card({ title, at, text, tone }: { title: string; at: number; text: string; tone: string }) {
  return (
    <div className={`w-72 shrink-0 rounded border p-2 ${tone}`}>
      <div className="mb-1 flex justify-between text-xs text-slate-600 dark:text-slate-400">
        <span className="font-semibold">{title}</span><span>{time(at)}</span>
      </div>
      <pre className="whitespace-pre-wrap break-all font-mono text-xs">{text}</pre>
    </div>
  );
}

export function LoopInspector({ loop }: { loop: LoopDiff | null }) {
  if (!loop) return null;
  const first = loop.turns[0]?.preview ?? "";
  const same = loop.turns.every((t) => t.preview === first);
  return (
    <section aria-label="Loop inspector" className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <h2 className="text-sm font-semibold">Loop inspector</h2>
      <p className="mb-3 text-sm">
        {same
          ? `${loop.repeats} identical turns: the agent repeated exactly the same step.`
          : `${loop.repeats} repeated turns; differences from the first are highlighted.`}{" "}
        <span className="font-mono text-xs text-slate-500 dark:text-slate-400">fingerprint {loop.fingerprint.slice(0, 12)}</span>
      </p>
      <div className="flex gap-3 overflow-x-auto pb-2">
        {loop.before && (
          <Card title="Before loop" at={loop.before.at} text={loop.before.preview}
            tone="border-slate-300 bg-slate-50 dark:border-slate-700 dark:bg-slate-800/50" />
        )}
        {loop.turns.map((t, i) => {
          const diff = i > 0 && t.preview !== first;
          return (
            <Card key={t.id} at={t.at}
              title={i === 0 ? "Repeat 1 (baseline)" : `Repeat ${i + 1}: ${diff ? "DIFFERS" : "identical"}`}
              text={t.preview}
              tone={diff
                ? "border-amber-500 bg-amber-50 dark:bg-amber-950"
                : "border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950/60"} />
          );
        })}
      </div>
    </section>
  );
}
