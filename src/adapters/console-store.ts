import {DatabaseSync} from 'node:sqlite';
import type {Exchange, ModelMode} from '../core/console-contracts.ts';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS console_sessions (
  id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  scenario TEXT,
  clock_ms INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS console_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  exchange_json TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  replay_offset INTEGER NOT NULL,
  replay_count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_console_messages_session ON console_messages(session_id, seq);
`;

interface PersistedSessionMeta {
  readonly id: string;
  readonly model: ModelMode;
  readonly scenario?: string;
  readonly clockMs?: number;
  readonly updatedAt: string;
}

interface PersistedMessageRecord {
  readonly summary: Exchange;
  readonly traceId: string;
  readonly offset: number;
  readonly count: number;
}

export interface ConsoleStore {
  listSessions(): PersistedSessionMeta[];
  getSession(id: string): PersistedSessionMeta | undefined;
  saveSession(meta: PersistedSessionMeta): void;
  deleteSession(id: string): void;
  listMessages(sessionId: string): PersistedMessageRecord[];
  appendMessage(sessionId: string, record: PersistedMessageRecord): void;
  close(): void;
}

type SessionRow = {
  id: string;
  model: ModelMode;
  scenario: string | null;
  clock_ms: number | null;
  updated_at: string;
};

type MessageRow = {
  exchange_json: string;
  trace_id: string;
  replay_offset: number;
  replay_count: number;
};

function toSessionMeta(row: SessionRow): PersistedSessionMeta {
  return {
    id: row.id,
    model: row.model,
    scenario: row.scenario ?? undefined,
    clockMs: row.clock_ms ?? undefined,
    updatedAt: row.updated_at,
  };
}

export function openConsoleStore(dbPath: string): ConsoleStore {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA busy_timeout=5000');
    db.exec(SCHEMA_SQL);
  } catch (error) {
    db.close();
    throw error;
  }

  return {
    listSessions() {
      const rows = db
        .prepare('SELECT id, model, scenario, clock_ms, updated_at FROM console_sessions ORDER BY updated_at DESC, id ASC')
        .all() as SessionRow[];
      return rows.map(toSessionMeta);
    },
    getSession(id) {
      const row = db
        .prepare('SELECT id, model, scenario, clock_ms, updated_at FROM console_sessions WHERE id = ?')
        .get(id) as SessionRow | undefined;
      return row ? toSessionMeta(row) : undefined;
    },
    saveSession(meta) {
      db.prepare(
        `INSERT INTO console_sessions (id, model, scenario, clock_ms, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           model = excluded.model,
           scenario = excluded.scenario,
           clock_ms = excluded.clock_ms,
           updated_at = excluded.updated_at`,
      ).run(meta.id, meta.model, meta.scenario ?? null, meta.clockMs ?? null, meta.updatedAt);
    },
    deleteSession(id) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM console_messages WHERE session_id = ?').run(id);
        db.prepare('DELETE FROM console_sessions WHERE id = ?').run(id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    listMessages(sessionId) {
      const rows = db
        .prepare(
          'SELECT exchange_json, trace_id, replay_offset, replay_count FROM console_messages WHERE session_id = ? ORDER BY seq ASC',
        )
        .all(sessionId) as MessageRow[];
      return rows.map(row => ({
        summary: JSON.parse(row.exchange_json) as Exchange,
        traceId: row.trace_id,
        offset: row.replay_offset,
        count: row.replay_count,
      }));
    },
    appendMessage(sessionId, record) {
      db.prepare(
        `INSERT INTO console_messages (session_id, run_id, exchange_json, trace_id, replay_offset, replay_count)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        sessionId,
        record.summary.runId,
        JSON.stringify(record.summary),
        record.traceId,
        record.offset,
        record.count,
      );
    },
    close: () => db.close(),
  };
}
