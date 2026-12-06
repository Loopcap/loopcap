import { useState } from "react";
import type { ControlRequest } from "../../../src/types/events";

interface Props {
  sessionKey: string | null;
}

export function Controls({ sessionKey }: Props) {
  const [scope, setScope] = useState<"session" | "all">("session");
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const target = scope === "session" && sessionKey ? sessionKey : undefined;

  async function send(path: "trip" | "reset") {
    setPending(path);
    setError(null);
    const body: ControlRequest = target ? { session: target } : {};
    try {
      const res = await fetch(`/api/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
    }
  }

  const btn = "rounded px-3 py-1.5 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50";
  return (
    <section aria-label="Controls" className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          Apply to
          <select
            className="rounded border border-slate-300 bg-white px-2 py-1 dark:border-slate-700 dark:bg-slate-900"
            value={scope}
            onChange={(e) => setScope(e.target.value as "session" | "all")}
          >
            <option value="session" disabled={!sessionKey}>Selected session</option>
            <option value="all">All sessions</option>
          </select>
        </label>
        <button type="button" disabled={pending !== null} onClick={() => void send("trip")}
          className={`${btn} bg-red-700 text-white hover:bg-red-800`}>
          {pending === "trip" ? "Tripping…" : "Trip breaker"}
        </button>
        <button type="button" disabled={pending !== null} onClick={() => void send("reset")}
          className={`${btn} border border-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800`}>
          {pending === "reset" ? "Resetting…" : "Reset"}
        </button>
      </div>
      {error && <p role="alert" className="mt-2 text-sm font-medium text-red-700 dark:text-red-300">Request failed: {error}</p>}
    </section>
  );
}
