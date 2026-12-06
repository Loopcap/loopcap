import { useEffect, useRef, useState } from "react";
import type {
  CircuitState,
  DashboardMessage,
  DashboardSnapshot,
  LoopCapEvent,
} from "../../src/types/events";

export type ConnectionStatus = "connecting" | "connected" | "reconnecting";

export interface LoopCapState {
  status: ConnectionStatus;
  snapshot: DashboardSnapshot | null;
  /** Newest last. */
  events: LoopCapEvent[];
}

const MAX_EVENTS = 300;

function foldEvent(snap: DashboardSnapshot, e: LoopCapEvent): DashboardSnapshot {
  if (e.type === "turn") {
    return {
      ...snap,
      sessions: snap.sessions.map((s): CircuitState =>
        s.id === e.session
          ? {
              ...s,
              health: e.health,
              // sessionSpentUsd is the session's total; cap spend restarts at each reset.
              capSpendUsd: s.capSpendUsd + e.costUsd,
              spentUsd: e.sessionSpentUsd,
              turns: s.turns + 1,
              streak: e.streak,
              lastSeenAt: e.at,
            }
          : s,
      ),
    };
  }
  if (e.type === "blocked") {
    return {
      ...snap,
      sessions: snap.sessions.map((s) =>
        s.id === e.session
          ? { ...s, blocked: s.blocked + 1, savedUsd: s.savedUsd + e.savedUsd, lastSeenAt: e.at }
          : s,
      ),
    };
  }
  return snap; // trip/reset are followed by a fresh snapshot
}

export function useLoopCap(): LoopCapState {
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [events, setEvents] = useState<LoopCapEvent[]>([]);
  const attempts = useRef(0);

  useEffect(() => {
    let es: EventSource | null = null;
    let timer: number | undefined;
    let closed = false;

    const connect = () => {
      es = new EventSource("/api/events");
      es.onopen = () => {
        attempts.current = 0;
        setStatus("connected");
      };
      es.onmessage = (m: MessageEvent<string>) => {
        let msg: DashboardMessage;
        try {
          msg = JSON.parse(m.data) as DashboardMessage;
        } catch {
          return;
        }
        if (msg.type === "snapshot") {
          setSnapshot(msg.snapshot);
          setEvents(msg.snapshot.recent.slice(-MAX_EVENTS));
        } else {
          const e = msg.event;
          setSnapshot((s) => (s ? foldEvent(s, e) : s));
          setEvents((list) => [...list, e].slice(-MAX_EVENTS));
        }
      };
      es.onerror = () => {
        es?.close();
        if (closed) return;
        setStatus("reconnecting");
        const delay = Math.min(15000, 500 * 2 ** attempts.current++);
        timer = window.setTimeout(connect, delay);
      };
    };
    connect();
    return () => {
      closed = true;
      es?.close();
      window.clearTimeout(timer);
    };
  }, []);

  return { status, snapshot, events };
}
