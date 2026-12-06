import { useMemo, useState } from "react";
import type { LoopDiff } from "../../src/types/events";
import { useLoopCap } from "./useLoopCap";
import { Header } from "./components/Header";
import { HealthBadge } from "./components/HealthBadge";
import { FuelGauge } from "./components/FuelGauge";
import { TurnStream } from "./components/TurnStream";
import { Controls } from "./components/Controls";
import { LoopInspector } from "./components/LoopInspector";

export function App() {
  const { status, snapshot, events } = useLoopCap();
  const [picked, setPicked] = useState<string | null>(null);
  const sessions = snapshot?.sessions ?? [];

  const session = useMemo(() => {
    const byId = sessions.find((s) => s.id === picked);
    if (byId) return byId;
    return [...sessions].sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0] ?? null;
  }, [sessions, picked]);

  const sessionEvents = useMemo(
    () => events.filter((e) => !session || !("session" in e) || e.session === null || e.session === session.id),
    [events, session],
  );

  const loop: LoopDiff | null = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e?.type === "reset" && (e.session === null || e.session === session?.id)) return null;
      if (e?.type === "trip" && (e.session === null || e.session === session?.id) && e.loop) return e.loop;
    }
    return null;
  }, [events, session]);

  return (
    <div className="mx-auto max-w-6xl">
      <Header status={status} sessions={sessions} selected={session?.id ?? null} onSelect={setPicked} />
      <main className="space-y-4 p-4">
        {!snapshot ? (
          <p className="text-sm text-slate-600 dark:text-slate-400">
            {status === "connected" ? "Loading…" : "Waiting for the LoopCap dashboard server. Is `loopcap start` running?"}
          </p>
        ) : (
          <>
            <div className="grid gap-4 md:grid-cols-[18rem_1fr]">
              <HealthBadge health={session?.health ?? (snapshot.globalTrip ? "TRIPPED" : "HEALTHY")}
                trip={session?.trip ?? null} globalTrip={snapshot.globalTrip} />
              {session ? (
                <FuelGauge session={session} limits={snapshot.limits} />
              ) : (
                <p className="rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
                  No traffic yet. Point your agent at http://localhost:4000 or run <code className="font-mono">loopcap demo</code>.
                </p>
              )}
            </div>
            <Controls sessionKey={session?.key ?? null} />
            <LoopInspector loop={loop} />
            <TurnStream events={sessionEvents} />
          </>
        )}
      </main>
    </div>
  );
}
