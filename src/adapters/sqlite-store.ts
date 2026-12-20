import {DatabaseSync} from 'node:sqlite';
import type {Plan, Replay} from '../core/planning.ts';
import {currentTimeMs, nowInDefaultZone} from '../core/calendar-time.ts';
import {
  HardPreferencesSchema,
  SoftStyleMemorySchema,
  type HardPreferences,
  type SoftStyleMemory,
} from '../core/schemas.ts';

const EVENT_DEDUP_WINDOW = 2000;

export interface ControlPlaneStoreOptions {
  readonly now?: () => number;
  /** Distinct accepted events, in first-seen order. */
  readonly eventDedupWindow?: number;
}

// Older stores also contain durable_alarms, idempotency_ledger, compensation_queue and preference_proposals.
// New stores no longer create them. Existing files keep them as they are: this code never reads or drops them.
// Keep the feishu_event_dedup name even if the channel changes, so existing dedup records stay effective.
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS planning_proposals (
  version INTEGER PRIMARY KEY,
  proposal_id TEXT NOT NULL UNIQUE,
  state_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS planning_replay (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS feishu_event_dedup (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_preferences (
  pref_key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export interface ControlPlaneStore {
  latestPlan(): Plan | undefined;
  listPlans(): Plan[];
  savePlan(plan: Plan): void;
  appendReplay(entry: Replay): void;
  readReplay(offset?: number, count?: number): Replay[];
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;

  /** Returns true if this channel event ID is newly recorded, false if duplicate. */
  recordInboundEventOnce(eventId: string): boolean;

  /** Hard preferences and soft style memory. */
  getHardPreferences(): HardPreferences | undefined;
  saveHardPreferences(prefs: HardPreferences): HardPreferences;
  getSoftStyleMemory(): SoftStyleMemory;
  saveSoftStyleMemory(memory: SoftStyleMemory): SoftStyleMemory;

  close(): void;
}

export function openControlPlaneStore(
  dbPath: string,
  options: ControlPlaneStoreOptions = {},
): ControlPlaneStore {
  const now = options.now ?? currentTimeMs;
  const eventDedupWindow = options.eventDedupWindow ?? EVENT_DEDUP_WINDOW;

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA busy_timeout=5000');
    db.exec(SCHEMA_SQL);
  } catch (error) {
    db.close();
    throw error;
  }

  const nowIso = () => nowInDefaultZone(now());

  function runTx<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function getMeta(key: string): string | undefined {
    const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(key) as {value: string} | undefined;
    return row?.value;
  }

  function setMeta(key: string, value: string): void {
    db.prepare(
      'INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, value);
  }

  function recordInboundEventOnce(eventId: string): boolean {
    if (!eventId.trim()) throw new Error('eventId must be non-empty');
    return runTx(() => {
      const result = db
        .prepare('INSERT OR IGNORE INTO feishu_event_dedup (event_id, received_at) VALUES (?, ?)')
        .run(eventId, nowIso());
      if (result.changes === 0) return false;
      // Ignored inserts can leave gaps in AUTOINCREMENT. Count stored rows instead.
      db.prepare(
        `DELETE FROM feishu_event_dedup WHERE seq <= (
           SELECT seq FROM feishu_event_dedup ORDER BY seq DESC LIMIT 1 OFFSET ?
         )`,
      ).run(eventDedupWindow);
      return true;
    });
  }

  function getHardPreferences(): HardPreferences | undefined {
    const row = db.prepare("SELECT value_json FROM user_preferences WHERE pref_key = 'hard'").get() as
      | {value_json: string}
      | undefined;
    if (!row) return undefined;
    return HardPreferencesSchema.parse(JSON.parse(row.value_json));
  }

  function saveHardPreferences(prefs: HardPreferences): HardPreferences {
    const valid = HardPreferencesSchema.parse(prefs);
    db.prepare(
      "INSERT INTO user_preferences (pref_key, value_json, updated_at) VALUES ('hard', ?, ?) ON CONFLICT(pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
    ).run(JSON.stringify(valid), nowIso());
    return valid;
  }

  function getSoftStyleMemory(): SoftStyleMemory {
    const row = db.prepare("SELECT value_json FROM user_preferences WHERE pref_key = 'soft'").get() as
      | {value_json: string}
      | undefined;
    if (!row) return {notes: [], updatedAt: nowIso()};
    return SoftStyleMemorySchema.parse(JSON.parse(row.value_json));
  }

  function saveSoftStyleMemory(memory: SoftStyleMemory): SoftStyleMemory {
    const valid = SoftStyleMemorySchema.parse(memory);
    db.prepare(
      "INSERT INTO user_preferences (pref_key, value_json, updated_at) VALUES ('soft', ?, ?) ON CONFLICT(pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
    ).run(JSON.stringify(valid), nowIso());
    return valid;
  }

  // Old cards are display-only. Do not rewrite historical JSON or authorize a legacy plan.
  function loadPlan(raw: string): Plan {
    const value = JSON.parse(raw);
    if (Array.isArray(value.changes)) return value;
    const slots = Array.isArray(value.slots) ? value.slots : [];
    const pending = value.status === 'writing' || value.status === 'unresolved';
    const closed = value.status === 'closed' || getMeta('legacy.closed.' + value.id) === String(value.version);
    const notice = value.status === 'partial' ? '部分日程已写入，请核对日历 · ' : '';
    return {
      id: value.id, version: value.version, summary: '历史提案（只读） · ' + notice + (value.goal?.goal ?? ''),
      legacy:true, deadline: value.deadline,
      status: closed ? 'closed' : pending ? 'unresolved' : value.status === 'done' ? 'done' : 'invalid',
      changes: slots.map((s: {title:string;start:string;end:string}) =>
        ({kind:'create', title:s.title, start:s.start, end:s.end})),
      before: slots.map(() => null),
    };
  }

  return {
    listPlans() {
      return db.prepare('SELECT state_json FROM planning_proposals ORDER BY version').all()
        .map(row => loadPlan(String(row.state_json)));
    },
    latestPlan() {
      const row = db.prepare('SELECT state_json FROM planning_proposals ORDER BY version DESC LIMIT 1').get();
      return row ? loadPlan(String(row.state_json)) : undefined;
    },
    savePlan(plan) {
      if (plan.legacy) throw new Error('Legacy plans are read-only');
      const result = db.prepare(`INSERT INTO planning_proposals (version, proposal_id, state_json) VALUES (?, ?, ?)
        ON CONFLICT(version) DO UPDATE SET state_json = excluded.state_json
        WHERE proposal_id = excluded.proposal_id`).run(plan.version, plan.id, JSON.stringify(plan));
      if (!result.changes) throw new Error('Stale proposal');
    },
    appendReplay(entry) {
      db.prepare('INSERT INTO planning_replay (entry_json) VALUES (?)').run(JSON.stringify(entry));
    },
    readReplay(offset = 0, count = -1) {
      return db.prepare('SELECT entry_json FROM planning_replay ORDER BY seq LIMIT ? OFFSET ?').all(count, offset)
        .map(row => JSON.parse(String(row.entry_json)) as Replay);
    },
    getMeta,
    setMeta,
    recordInboundEventOnce,
    getHardPreferences,
    saveHardPreferences,
    getSoftStyleMemory,
    saveSoftStyleMemory,
    close: () => db.close(),
  };
}
