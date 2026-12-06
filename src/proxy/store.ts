import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { Trip } from "./breaker.js";
import type { TurnEvent } from "./events.js";

// Loaded at runtime so bundlers do not rewrite the "node:" prefix, which node:sqlite requires.
const { DatabaseSync: Database } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

/** SQLite log of turns and trips. Holds token counts and costs, never prompts or keys. */
export class Store {
  private readonly db: DatabaseSync;
  private readonly insertTurn: StatementSync;
  private readonly insertTrip: StatementSync;

  constructor(path: string) {
    // Owner-only: the log reveals which models you use and what you spend.
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        session TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        status INTEGER NOT NULL,
        complete INTEGER NOT NULL,
        latency_ms REAL NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        cost_usd REAL NOT NULL,
        priced INTEGER NOT NULL,
        fingerprint TEXT
      );
      CREATE INDEX IF NOT EXISTS turns_by_session ON turns (session, at);
      CREATE TABLE IF NOT EXISTS trips (
        at INTEGER NOT NULL,
        session TEXT,
        kind TEXT NOT NULL,
        detail TEXT NOT NULL
      );
    `);
    this.insertTurn = this.db.prepare(
      "INSERT OR REPLACE INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.insertTrip = this.db.prepare("INSERT INTO trips VALUES (?, ?, ?, ?)");
  }

  recordTurn(e: TurnEvent): void {
    const u = e.usage;
    this.insertTurn.run(
      e.id, e.at, e.session, e.provider, e.model, e.status, e.complete ? 1 : 0, e.latencyMs,
      u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWrite5mTokens + u.cacheWrite1hTokens,
      e.costUsd, e.priced ? 1 : 0, e.fingerprint,
    );
  }

  recordTrip(session: string | null, trip: Trip): void {
    this.insertTrip.run(trip.at, session, trip.kind, trip.detail);
  }

  close(): void {
    this.db.close();
  }
}
