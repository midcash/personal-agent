import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {
  CalendarDomainError,
  CalendarUpdateApprovalSchema,
  LocalCalendarEventSchema,
  assertBatchFits,
  CalendarChangesSchema,
  findOverlappingEvents,
  intervalsOverlap,
  type AgentCalendarPort,
  type CalendarBatch,
  type LocalCalendarEvent,
} from '../core/calendar.ts';
import {DEFAULT_TIME_ZONE, currentTimeMs, instant, nowInDefaultZone, range} from '../core/calendar-time.ts';
import type {CalendarTimeWindow} from '../core/ports.ts';

export const LOCAL_AGENT_CALENDAR_ID = 'local-agent';
export const LOCAL_USER_CALENDAR_ID = 'local-user';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  start_iso TEXT NOT NULL,
  end_iso TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  description TEXT,
  source TEXT NOT NULL CHECK (source IN ('user', 'agent')),
  locked INTEGER NOT NULL CHECK (locked IN (0, 1)),
  version INTEGER NOT NULL CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS calendar_idempotency (
  idempotency_key TEXT PRIMARY KEY,
  operation TEXT NOT NULL CHECK (operation IN ('create', 'update')),
  target_id TEXT,
  request_hash TEXT NOT NULL,
  approval_id TEXT,
  event_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS calendar_receipts ON calendar_idempotency (approval_id);
`;

// Node 22's SQLite TEXT reader stops at embedded NUL. Read free text as bytes to
// preserve every UTF-8 character, including in existing databases.
const EVENT_SELECT = `SELECT id, CAST(title AS BLOB) AS title, start_iso, end_iso, time_zone,
  CAST(description AS BLOB) AS description, source, locked, version, created_at, updated_at, deleted_at
  FROM calendar_events`;

type EventRow = {
  id: string;
  title: Uint8Array;
  start_iso: string;
  end_iso: string;
  time_zone: string;
  description: Uint8Array | null;
  source: 'user' | 'agent';
  locked: number;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

type IdempotencyRow = {
  idempotency_key: string;
  operation: 'create' | 'update';
  target_id: string | null;
  request_hash: string;
  approval_id: string | null;
  event_id: string;
};

export interface CreateUserEventInput {
  readonly id?: string;
  readonly title: string;
  readonly start: string;
  readonly end: string;
  readonly timeZone?: string;
  readonly description?: string;
  readonly locked?: boolean;
}

export interface UpdateUserEventInput {
  readonly title?: string;
  readonly start?: string;
  readonly end?: string;
  readonly description?: string | null;
  readonly locked?: boolean;
  readonly expectedVersion?: number;
}

interface EventMutationResult {
  readonly event: LocalCalendarEvent;
  readonly overlaps: string[];
}

export interface LocalCalendarOptions {
  readonly now?: () => number;
}

export interface LocalCalendar {
  listEvents(window?: CalendarTimeWindow): LocalCalendarEvent[];
  listDeletedEvents(): LocalCalendarEvent[];
  getEvent(id: string): LocalCalendarEvent | undefined;
  createUserEvent(input: CreateUserEventInput): EventMutationResult;
  updateUserEvent(id: string, patch: UpdateUserEventInput): EventMutationResult;
  softDeleteEvent(id: string, expectedVersion?: number): LocalCalendarEvent;
  restoreEvent(id: string, expectedVersion?: number): EventMutationResult;
  asAgentPort(): AgentCalendarPort;
  close(): void;
}

function fromRow(row: EventRow): LocalCalendarEvent {
  return LocalCalendarEventSchema.parse({
    id: row.id,
    title: Buffer.from(row.title).toString('utf8'),
    start: row.start_iso,
    end: row.end_iso,
    timeZone: row.time_zone,
    description: row.description === null ? undefined : Buffer.from(row.description).toString('utf8'),
    source: row.source,
    locked: row.locked === 1,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.deleted_at ? {deletedAt: row.deleted_at} : {}),
  });
}

function sortByStart(events: LocalCalendarEvent[]): LocalCalendarEvent[] {
  return events.sort((a, b) => instant(a.start) - instant(b.start) || a.id.localeCompare(b.id));
}

function digestRequest(payload: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function openLocalCalendar(dbPath: string, options: LocalCalendarOptions = {}): LocalCalendar {
  const now = options.now ?? currentTimeMs;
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

  function runTx<T>(fn: () => T, begin: 'BEGIN' | 'BEGIN IMMEDIATE' = 'BEGIN IMMEDIATE'): T {
    db.exec(begin);
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function loadAllActive(): LocalCalendarEvent[] {
    const rows = db.prepare(EVENT_SELECT + ' WHERE deleted_at IS NULL').all() as EventRow[];
    return sortByStart(rows.map(fromRow));
  }

  function listEvents(window?: CalendarTimeWindow): LocalCalendarEvent[] {
    if (window) range(window.startIso, window.endIso);
    const active = loadAllActive();
    if (!window) return active;
    return active.filter(event => intervalsOverlap(event.start, event.end, window.startIso, window.endIso));
  }

  function listDeletedEvents(): LocalCalendarEvent[] {
    const rows = db
      .prepare(EVENT_SELECT + ' WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id ASC')
      .all() as EventRow[];
    return rows.map(fromRow);
  }

  function getEvent(id: string): LocalCalendarEvent | undefined {
    const row = db.prepare(EVENT_SELECT + ' WHERE id = ?').get(id) as EventRow | undefined;
    return row ? fromRow(row) : undefined;
  }

  function insertEvent(event: LocalCalendarEvent): void {
    db.prepare(
      `INSERT INTO calendar_events
        (id, title, start_iso, end_iso, time_zone, description, source, locked, version, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      event.id,
      event.title,
      event.start,
      event.end,
      event.timeZone,
      event.description ?? null,
      event.source,
      event.locked ? 1 : 0,
      event.version,
      event.createdAt,
      event.updatedAt,
      event.deletedAt ?? null,
    );
  }

  function createUserEvent(input: CreateUserEventInput): EventMutationResult {
    return runTx(() => {
      const stamp = nowIso();
      const event = LocalCalendarEventSchema.parse({
        id: input.id ?? `user-ev-${randomUUID()}`,
        title: input.title,
        start: input.start,
        end: input.end,
        timeZone: input.timeZone ?? DEFAULT_TIME_ZONE,
        description: input.description?.trim() ? input.description.trim() : undefined,
        source: 'user',
        locked: input.locked ?? true,
        version: 1,
        createdAt: stamp,
        updatedAt: stamp,
      });
      insertEvent(event);
      const overlaps = findOverlappingEvents(event, loadAllActive());
      return {event, overlaps};
    });
  }

  function updateUserEvent(id: string, patch: UpdateUserEventInput): EventMutationResult {
    return runTx(() => {
      const existing = getEvent(id);
      if (!existing) throw new CalendarDomainError('not_found', '日程不存在');
      if (existing.deletedAt) throw new CalendarDomainError('already_deleted', '日程已删除，请先恢复后再编辑');
      if (patch.expectedVersion !== undefined && existing.version !== patch.expectedVersion) {
        throw new CalendarDomainError('version_conflict', '日程已被更新，请刷新后重试');
      }
      const nextDescription =
        patch.description === undefined
          ? existing.description
          : patch.description === null || !patch.description.trim()
            ? undefined
            : patch.description.trim();
      const updated = LocalCalendarEventSchema.parse({
        ...existing,
        title: patch.title ?? existing.title,
        start: patch.start ?? existing.start,
        end: patch.end ?? existing.end,
        description: nextDescription,
        locked: patch.locked ?? existing.locked,
        version: existing.version + 1,
        updatedAt: nowIso(),
      });
      db.prepare(
        `UPDATE calendar_events
         SET title = ?, start_iso = ?, end_iso = ?, description = ?, locked = ?, version = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        updated.title,
        updated.start,
        updated.end,
        updated.description ?? null,
        updated.locked ? 1 : 0,
        updated.version,
        updated.updatedAt,
        updated.id,
      );
      const overlaps = findOverlappingEvents(updated, loadAllActive());
      return {event: updated, overlaps};
    });
  }

  function softDeleteEvent(id: string, expectedVersion?: number): LocalCalendarEvent {
    return runTx(() => {
      const existing = getEvent(id);
      if (!existing) throw new CalendarDomainError('not_found', '日程不存在');
      if (expectedVersion !== undefined && existing.version !== expectedVersion) {
        throw new CalendarDomainError('version_conflict', '日程已被更新，请刷新后重试');
      }
      if (existing.deletedAt) return existing;
      const stamp = nowIso();
      const deleted = LocalCalendarEventSchema.parse({
        ...existing,
        version: existing.version + 1,
        updatedAt: stamp,
        deletedAt: stamp,
      });
      db.prepare(
        'UPDATE calendar_events SET version = ?, updated_at = ?, deleted_at = ? WHERE id = ?',
      ).run(deleted.version, deleted.updatedAt, deleted.deletedAt ?? null, deleted.id);
      return deleted;
    });
  }

  function restoreEvent(id: string, expectedVersion?: number): EventMutationResult {
    return runTx(() => {
      const existing = getEvent(id);
      if (!existing) throw new CalendarDomainError('not_found', '日程不存在');
      if (expectedVersion !== undefined && existing.version !== expectedVersion) {
        throw new CalendarDomainError('version_conflict', '日程已被更新，请刷新后重试');
      }
      if (!existing.deletedAt) throw new CalendarDomainError('not_deleted', '日程未被删除');
      const {deletedAt: _deletedAt, ...activeFields} = existing;
      const restored = LocalCalendarEventSchema.parse({
        ...activeFields,
        version: existing.version + 1,
        updatedAt: nowIso(),
      });
      db.prepare(
        'UPDATE calendar_events SET version = ?, updated_at = ?, deleted_at = NULL WHERE id = ?',
      ).run(restored.version, restored.updatedAt, restored.id);
      const overlaps = findOverlappingEvents(restored, loadAllActive());
      return {event: restored, overlaps};
    });
  }

  function receiptFor(batch: CalendarBatch) {
    const {idempotencyKey} = batch;
    const approval = CalendarUpdateApprovalSchema.safeParse(batch.approval);
    if (!approval.success) {
      throw new CalendarDomainError('approval_required', '写入日程前必须持有有效的用户确认凭证');
    }
    const changes = CalendarChangesSchema.safeParse(batch.changes);
    if (!changes.success || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      throw new CalendarDomainError('invalid_batch', '无效的日程变更或幂等键');
    }
    const requestHash = digestRequest({idempotencyKey, approval: approval.data, changes: changes.data});
    return changes.data.map((change, index) => ({
      change,
      approvalId: approval.data.approvalId,
      requestHash,
      // The first row occupies the original key, including across upgrades from single writes.
      key: index === 0 ? idempotencyKey : digestRequest({idempotencyKey, index}),
      target: change.kind === 'update' ? change.id : null,
    }));
  }

  function readReceipt(receipt: ReturnType<typeof receiptFor>): LocalCalendarEvent[] | undefined {
    const rows = db.prepare(
      'SELECT * FROM calendar_idempotency WHERE approval_id = ? OR idempotency_key = ?',
    ).all(receipt[0].approvalId, receipt[0].key) as IdempotencyRow[];
    if (!rows.length) return undefined;
    const conflict = () => new CalendarDomainError('idempotency_conflict', '确认凭证或幂等键已绑定其他变更');
    if (rows.length !== receipt.length) throw conflict();
    return receipt.map(({key, target, requestHash, approvalId, change}) => {
      const row = rows.find(item => item.idempotency_key === key);
      if (!row || row.operation !== change.kind || row.target_id !== target ||
          row.request_hash !== requestHash || row.approval_id !== approvalId) throw conflict();
      const event = getEvent(row.event_id);
      if (!event) throw new CalendarDomainError('idempotency_conflict', '幂等记录关联的日程不存在');
      return event;
    });
  }

  function applyBatch(input: CalendarBatch): LocalCalendarEvent[] {
    const receipt = receiptFor(input);
    return runTx(() => {
      const replayed = readReceipt(receipt);
      if (replayed) return replayed;
      const events = loadAllActive();
      for (const {target} of receipt) {
        if (!target) continue;
        const event = getEvent(target);
        if (event?.deletedAt) throw new CalendarDomainError('already_deleted', '日程已删除');
      }
      const at = now();
      assertBatchFits(receipt.map(item => item.change), events, at);
      const stamp = nowInDefaultZone(at);
      return receipt.map(({key, target, change, requestHash, approvalId}) => {
        let event: LocalCalendarEvent;
        if (change.kind === 'create') {
          event = LocalCalendarEventSchema.parse({
            ...change, description: change.description, id: `agent-ev-${randomUUID()}`, source: 'agent', locked: false, version: 1,
            createdAt: stamp, updatedAt: stamp,
          });
          insertEvent(event);
        } else {
          const current = events.find(item => item.id === change.id)!;
          event = LocalCalendarEventSchema.parse({
            ...current, ...change, description: change.description ?? current.description,
            version: current.version + 1, updatedAt: stamp,
          });
          db.prepare(
            `UPDATE calendar_events
             SET title = ?, start_iso = ?, end_iso = ?, description = ?, version = ?, updated_at = ?
             WHERE id = ?`,
          ).run(event.title, event.start, event.end, event.description ?? null, event.version, stamp, event.id);
        }
        db.prepare(
          `INSERT INTO calendar_idempotency
            (idempotency_key, operation, target_id, request_hash, approval_id, event_id, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(key, change.kind, target, requestHash, approvalId, event.id, stamp);
        return event;
      });
    });
  }

  function asAgentPort(): AgentCalendarPort {
    return {
      listEvents,
      getEvent,
      applyBatch,
      readBatch: input => runTx(() => readReceipt(receiptFor(input)), 'BEGIN'),
      createEvent({approval, idempotencyKey, ...fields}) {
        return applyBatch({approval, idempotencyKey, changes: [{...fields, kind: 'create'}]})[0];
      },
      updateUnlockedEvent({approval, idempotencyKey, ...fields}) {
        const current = getEvent(fields.id);
        if (!current) throw new CalendarDomainError('not_found', '日程不存在');
        return applyBatch({approval, idempotencyKey, changes: [{
          ...fields, kind: 'update', title: fields.title ?? current.title, start: fields.start ?? current.start,
          end: fields.end ?? current.end,
        }]})[0];
      },
    };
  }

  return {
    listEvents,
    listDeletedEvents,
    getEvent,
    createUserEvent,
    updateUserEvent,
    softDeleteEvent,
    restoreEvent,
    asAgentPort,
    close: () => db.close(),
  };
}
