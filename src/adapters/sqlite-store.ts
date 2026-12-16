import {DatabaseSync} from 'node:sqlite';
import type {Plan, Replay} from '../core/planning.ts';
import {currentTimeMs, nowInDefaultZone} from '../core/calendar-time.ts';
import {
  DEFAULT_HARD_PREFERENCES,
  HardPreferencesSchema,
  MasteredItemSchema,
  PreferenceProposalSchema,
  SoftStyleMemorySchema,
  StudyTaskRecordSchema,
  ToLearnItemSchema,
  type HardPreferences,
  type MasteredItem,
  type PreferenceProposal,
  type SoftStyleMemory,
  type StudyTaskRecord,
  type ToLearnItem,
} from '../core/schemas.ts';

export const EVENT_DEDUP_WINDOW = 2000;
export const IDEMPOTENCY_RETENTION_WINDOW = 2000;

export type IdempotencyStatus = 'PENDING' | 'COMMITTED' | 'FAILED';

export type IdempotencyClaim =
  | {readonly acquired: true; readonly attemptId: number}
  | {readonly acquired: false; readonly existing: IdempotencyRecord};

export interface IdempotencyRecord {
  readonly idempotencyKey: string;
  readonly scope: string;
  readonly status: IdempotencyStatus;
  readonly result: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CompensationEntry {
  readonly id: number;
  readonly idempotencyKey: string;
  readonly operation: string;
  readonly payload: unknown;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly status: 'PENDING' | 'RESOLVED' | 'DEAD';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ControlPlaneStoreOptions {
  readonly now?: () => number;
  /** Distinct accepted events, in first-seen order. */
  readonly eventDedupWindow?: number;
  /** Successful writes, in settlement order. Failures and in-flight writes do not count. */
  readonly idempotencyRetentionWindow?: number;
}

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

CREATE TABLE IF NOT EXISTS study_tasks (
  task_id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  state TEXT NOT NULL,
  state_version INTEGER NOT NULL DEFAULT 1,
  conversation_id INTEGER,
  scheduled_start TEXT,
  scheduled_end TEXT,
  calendar_event_id TEXT,
  trace_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_study_tasks_state ON study_tasks (state, updated_at);

CREATE TABLE IF NOT EXISTS durable_alarms (
  alarm_key TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  fire_at_ms INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'ARMED',
  created_at TEXT NOT NULL,
  fired_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_durable_alarms_due ON durable_alarms (status, fire_at_ms);

CREATE TABLE IF NOT EXISTS idempotency_ledger (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_committed ON idempotency_ledger(seq) WHERE status = 'COMMITTED';

CREATE TABLE IF NOT EXISTS compensation_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  operation TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_compensation_status ON compensation_queue (status, id);

CREATE TABLE IF NOT EXISTS feishu_event_dedup (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_dag_cache (
  cache_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  synced_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_dag_kind ON knowledge_dag_cache (kind);

CREATE TABLE IF NOT EXISTS user_preferences (
  pref_key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS preference_proposals (
  id TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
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

  /** Returns true if this Feishu event_id is newly recorded, false if duplicate. */
  recordInboundEventOnce(eventId: string): boolean;

  /** Idempotency ledger helpers for side-effectful external mutations. */
  getIdempotency(idempotencyKey: string): IdempotencyRecord | undefined;
  beginIdempotency(idempotencyKey: string, scope: string): IdempotencyClaim;
  commitIdempotency(idempotencyKey: string, attemptId: number, result: unknown): void;
  failIdempotency(idempotencyKey: string, attemptId: number, errorPayload: unknown): void;

  /** Cross-process durable compensation queue (distinct from in-process cockatiel retries). */
  enqueueCompensation(idempotencyKey: string, operation: string, payload: unknown, lastError?: string): void;
  listPendingCompensations(): CompensationEntry[];
  markCompensationResolved(idempotencyKey: string): void;

  /** Updates must advance stateVersion and preserve the task's topicId binding. */
  upsertStudyTask(task: StudyTaskRecord): void;
  getStudyTask(taskId: string): StudyTaskRecord | undefined;
  listStudyTasks(): StudyTaskRecord[];

  /** Hard preferences, soft style memory, and HITL proposals. */
  getHardPreferences(): HardPreferences;
  saveHardPreferences(prefs: HardPreferences): HardPreferences;
  getSoftStyleMemory(): SoftStyleMemory;
  saveSoftStyleMemory(memory: SoftStyleMemory): SoftStyleMemory;
  saveProposal(proposal: PreferenceProposal): void;
  listProposals(status?: PreferenceProposal['status']): PreferenceProposal[];

  /** Local SQLite snapshot cache of Notion dual databases (fallback on 429 / offline). */
  replaceKnowledgeSnapshot(toLearn: readonly ToLearnItem[], mastered: readonly MasteredItem[]): {syncedAt: string};
  getKnowledgeSnapshot(): {toLearn: ToLearnItem[]; mastered: MasteredItem[]; syncedAt: string | null};

  close(): void;
}

export function openControlPlaneStore(
  dbPath: string,
  options: ControlPlaneStoreOptions = {},
): ControlPlaneStore {
  const now = options.now ?? currentTimeMs;
  const eventDedupWindow = options.eventDedupWindow ?? EVENT_DEDUP_WINDOW;
  const idempotencyRetentionWindow = options.idempotencyRetentionWindow ?? IDEMPOTENCY_RETENTION_WINDOW;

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

  function mapIdempotencyRow(row: {
    idempotency_key: string;
    scope: string;
    status: string;
    result_json: string | null;
    created_at: string;
    updated_at: string;
  }): IdempotencyRecord {
    return {
      idempotencyKey: row.idempotency_key,
      scope: row.scope,
      status: row.status as IdempotencyStatus,
      result: row.result_json ? JSON.parse(row.result_json) : undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function getIdempotency(idempotencyKey: string): IdempotencyRecord | undefined {
    const row = db
      .prepare(
        'SELECT idempotency_key, scope, status, result_json, created_at, updated_at FROM idempotency_ledger WHERE idempotency_key = ?',
      )
      .get(idempotencyKey) as
      | {
          idempotency_key: string;
          scope: string;
          status: string;
          result_json: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    return row ? mapIdempotencyRow(row) : undefined;
  }

  function beginIdempotency(idempotencyKey: string, scope: string): IdempotencyClaim {
    if (!idempotencyKey.trim()) throw new Error('idempotencyKey must be non-empty');
    return runTx(() => {
      const existing = getIdempotency(idempotencyKey);
      if (existing && existing.status !== 'FAILED') return {acquired: false, existing};
      // BEGIN IMMEDIATE serializes acquisition. A fresh AUTOINCREMENT seq fences
      // old callbacks even after a retry, a restart or eviction and reuse of the key.
      const ts = nowIso();
      const row = db.prepare(
        `INSERT OR REPLACE INTO idempotency_ledger (idempotency_key, scope, status, created_at, updated_at)
         VALUES (?, ?, 'PENDING', ?, ?) RETURNING seq`,
      ).get(idempotencyKey, existing?.scope ?? scope, existing?.createdAt ?? ts, ts) as {seq: number};
      return {acquired: true, attemptId: row.seq};
    });
  }

  function settleIdempotency(key: string, attemptId: number, status: 'COMMITTED' | 'FAILED', result: unknown): void {
    const payload = JSON.stringify(result ?? null);
    runTx(() => {
      // Only the matching attempt can replace its row. Its new seq orders settlements
      // independently of when the key was created or whether the clock advanced.
      const {changes} = db.prepare(
        `INSERT OR REPLACE INTO idempotency_ledger
           (idempotency_key, scope, status, result_json, created_at, updated_at)
         SELECT idempotency_key, scope, ?, ?, created_at, ?
         FROM idempotency_ledger WHERE idempotency_key = ? AND seq = ? AND status = 'PENDING'`,
      ).run(status, payload, nowIso(), key, attemptId);
      if (!changes) throw new Error('No matching PENDING idempotency attempt');
      if (status === 'COMMITTED') {
        db.prepare(
          `DELETE FROM idempotency_ledger WHERE status = 'COMMITTED' AND seq <= (
             SELECT seq FROM idempotency_ledger WHERE status = 'COMMITTED' ORDER BY seq DESC LIMIT 1 OFFSET ?
           )`,
        ).run(idempotencyRetentionWindow);
      }
    });
  }

  function enqueueCompensation(
    idempotencyKey: string,
    operation: string,
    payload: unknown,
    lastError?: string,
  ): void {
    const ts = nowIso();
    db.prepare(
      `INSERT INTO compensation_queue (idempotency_key, operation, payload_json, attempts, last_error, status, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, 'PENDING', ?, ?)
       ON CONFLICT(idempotency_key) DO UPDATE SET
         attempts = attempts + 1,
         last_error = excluded.last_error,
         status = 'PENDING',
         updated_at = excluded.updated_at`,
    ).run(idempotencyKey, operation, JSON.stringify(payload ?? null), lastError ?? null, ts, ts);
  }

  function listPendingCompensations(): CompensationEntry[] {
    const rows = db
      .prepare(
        "SELECT id, idempotency_key, operation, payload_json, attempts, last_error, status, created_at, updated_at FROM compensation_queue WHERE status = 'PENDING' ORDER BY id ASC",
      )
      .all() as {
      id: number;
      idempotency_key: string;
      operation: string;
      payload_json: string;
      attempts: number;
      last_error: string | null;
      status: string;
      created_at: string;
      updated_at: string;
    }[];
    return rows.map(r => ({
      id: r.id,
      idempotencyKey: r.idempotency_key,
      operation: r.operation,
      payload: JSON.parse(r.payload_json),
      attempts: r.attempts,
      lastError: r.last_error,
      status: r.status as CompensationEntry['status'],
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  function markCompensationResolved(idempotencyKey: string): void {
    db.prepare("UPDATE compensation_queue SET status = 'RESOLVED', updated_at = ? WHERE idempotency_key = ?").run(
      nowIso(),
      idempotencyKey,
    );
  }

  function upsertStudyTask(task: StudyTaskRecord): void {
    const valid = StudyTaskRecordSchema.parse(task);
    const {changes} = db.prepare(
      `INSERT INTO study_tasks (
         task_id, topic_id, topic, state, state_version, conversation_id,
         scheduled_start, scheduled_end, calendar_event_id, trace_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET
         topic = excluded.topic,
         state = excluded.state,
         state_version = excluded.state_version,
         conversation_id = excluded.conversation_id,
         scheduled_start = excluded.scheduled_start,
         scheduled_end = excluded.scheduled_end,
         calendar_event_id = excluded.calendar_event_id,
         trace_id = excluded.trace_id,
         updated_at = excluded.updated_at
       WHERE excluded.state_version > study_tasks.state_version
         AND excluded.topic_id = study_tasks.topic_id`,
    ).run(
      valid.taskId,
      valid.topicId,
      valid.topic,
      valid.state,
      valid.stateVersion,
      valid.conversationId,
      valid.scheduledStart,
      valid.scheduledEnd,
      valid.calendarEventId,
      valid.traceId,
      valid.createdAt,
      valid.updatedAt,
    );
    if (!changes) throw new Error('Study task conflict: stateVersion must advance and topicId cannot change');
  }

  function mapStudyTaskRow(row: Record<string, unknown>): StudyTaskRecord {
    return StudyTaskRecordSchema.parse({
      taskId: row.task_id,
      topicId: row.topic_id,
      topic: row.topic,
      state: row.state,
      stateVersion: row.state_version,
      conversationId: row.conversation_id,
      scheduledStart: row.scheduled_start,
      scheduledEnd: row.scheduled_end,
      calendarEventId: row.calendar_event_id,
      traceId: row.trace_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  function getStudyTask(taskId: string): StudyTaskRecord | undefined {
    const row = db.prepare('SELECT * FROM study_tasks WHERE task_id = ?').get(taskId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapStudyTaskRow(row) : undefined;
  }

  function listStudyTasks(): StudyTaskRecord[] {
    const rows = db.prepare('SELECT * FROM study_tasks ORDER BY updated_at DESC').all() as Record<string, unknown>[];
    return rows.map(mapStudyTaskRow);
  }

  function getHardPreferences(): HardPreferences {
    const row = db.prepare("SELECT value_json FROM user_preferences WHERE pref_key = 'hard'").get() as
      | {value_json: string}
      | undefined;
    if (!row) return DEFAULT_HARD_PREFERENCES;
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

  function saveProposal(proposal: PreferenceProposal): void {
    const valid = PreferenceProposalSchema.parse(proposal);
    db.prepare(
      `INSERT INTO preference_proposals (id, payload_json, status, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         payload_json = excluded.payload_json,
         status = excluded.status,
         resolved_at = excluded.resolved_at`,
    ).run(valid.id, JSON.stringify(valid), valid.status, valid.createdAt, valid.resolvedAt ?? null);
  }

  function listProposals(status?: PreferenceProposal['status']): PreferenceProposal[] {
    const rows = (
      status
        ? db
            .prepare('SELECT payload_json FROM preference_proposals WHERE status = ? ORDER BY created_at DESC')
            .all(status)
        : db.prepare('SELECT payload_json FROM preference_proposals ORDER BY created_at DESC').all()
    ) as {payload_json: string}[];
    return rows.map(row => PreferenceProposalSchema.parse(JSON.parse(row.payload_json)));
  }

  function replaceKnowledgeSnapshot(
    toLearn: readonly ToLearnItem[],
    mastered: readonly MasteredItem[],
  ): {syncedAt: string} {
    const validToLearn = toLearn.map(item => ToLearnItemSchema.parse(item));
    const validMastered = mastered.map(item => MasteredItemSchema.parse(item));
    const syncedAt = nowIso();
    runTx(() => {
      db.exec('DELETE FROM knowledge_dag_cache');
      const insert = db.prepare(
        'INSERT INTO knowledge_dag_cache (cache_key, kind, payload_json, synced_at) VALUES (?, ?, ?, ?)',
      );
      for (const item of validToLearn) {
        insert.run(`to_learn:${item.id}`, 'to_learn', JSON.stringify(item), syncedAt);
      }
      for (const item of validMastered) {
        insert.run(`mastered:${item.id}`, 'mastered', JSON.stringify(item), syncedAt);
      }
      setMeta('knowledge_dag_synced_at', syncedAt);
    });
    return {syncedAt};
  }

  function getKnowledgeSnapshot(): {toLearn: ToLearnItem[]; mastered: MasteredItem[]; syncedAt: string | null} {
    const rows = db.prepare('SELECT kind, payload_json FROM knowledge_dag_cache').all() as {
      kind: string;
      payload_json: string;
    }[];
    const toLearn: ToLearnItem[] = [];
    const mastered: MasteredItem[] = [];
    for (const row of rows) {
      if (row.kind === 'to_learn') toLearn.push(ToLearnItemSchema.parse(JSON.parse(row.payload_json)));
      else if (row.kind === 'mastered') mastered.push(MasteredItemSchema.parse(JSON.parse(row.payload_json)));
    }
    return {toLearn, mastered, syncedAt: getMeta('knowledge_dag_synced_at') ?? null};
  }

  return {
    listPlans() {
      return db.prepare('SELECT state_json FROM planning_proposals ORDER BY version').all()
        .map(row => JSON.parse(String(row.state_json)) as Plan);
    },
    latestPlan() {
      const row = db.prepare('SELECT state_json FROM planning_proposals ORDER BY version DESC LIMIT 1').get();
      return row ? JSON.parse(String(row.state_json)) as Plan : undefined;
    },
    savePlan(plan) {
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
    getIdempotency,
    beginIdempotency,
    commitIdempotency: (key, attemptId, result) => settleIdempotency(key, attemptId, 'COMMITTED', result),
    failIdempotency: (key, attemptId, error) => settleIdempotency(key, attemptId, 'FAILED', error),
    enqueueCompensation,
    listPendingCompensations,
    markCompensationResolved,
    upsertStudyTask,
    getStudyTask,
    listStudyTasks,
    getHardPreferences,
    saveHardPreferences,
    getSoftStyleMemory,
    saveSoftStyleMemory,
    saveProposal,
    listProposals,
    replaceKnowledgeSnapshot,
    getKnowledgeSnapshot,
    close: () => db.close(),
  };
}
