import type { CircuitState } from "../../../src/types/events";
import type { ConnectionStatus } from "../useLoopCap";

interface Props {
  status: ConnectionStatus;
  sessions: CircuitState[];
  selected: string | null;
  onSelect: (id: string) => void;
}

export function Header({ status, sessions, selected, onSelect }: Props) {
  const ok = status === "connected";
  return (
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
      <h1 className="text-lg font-semibold tracking-tight">
        LoopCap <span className="font-normal text-slate-500 dark:text-slate-400">Mission Control</span>
      </h1>
      <div className="flex items-center gap-4">
        {sessions.length > 1 && (
          <label className="flex items-center gap-2 text-sm">
            Session
            <select
              className="rounded border border-slate-300 bg-white px-2 py-1 dark:border-slate-700 dark:bg-slate-900"
              value={selected ?? ""}
              onChange={(e) => onSelect(e.target.value)}
            >
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.key} ({new Date(s.startedAt).toLocaleTimeString([], { hour12: false })})
                </option>
              ))}
            </select>
          </label>
        )}
        <span role="status" className="flex items-center gap-2 text-sm">
          <span
            aria-hidden
            className={`inline-block h-2.5 w-2.5 rounded-full ${ok ? "bg-emerald-500" : "animate-pulse bg-amber-500"}`}
          />
          {ok ? "Connected" : status === "connecting" ? "Connecting…" : "Reconnecting…"}
        </span>
      </div>
    </header>
  );
}
