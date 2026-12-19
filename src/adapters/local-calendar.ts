import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {
  CalendarDomainError,
  CalendarUpdateApprovalSchema,
  LocalCalendarEventSchema,
  canAgentMutateEvent,
  findOverlappingEvents,
  intervalsOverlap,
  type AgentCalendarPort,
  type AgentUpdateEventInput,
  type LocalCalendarEvent,
} from '../core/calendar.ts';
import {DEFAULT_TIME_ZONE, currentTimeMs, instant, nowInDefaultZone, range} from '../core/calendar-time.ts';
import type {CalendarTimeWindow, CreateStudyEventInput, PlanningCalendar} from '../core/ports.ts';
import type {CalendarEvent} from '../core/schemas.ts';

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
`;

type EventRow = {
  id: string;
  title: string;
  start_iso: string;
  end_iso: string;
  time_zone: string;
  description: string | null;
  source: 'user' | 'agent';
  locked: number;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

type IdempotencyRow = {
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
  asPlanningPort(): PlanningCalendar;
  close(): void;
}

function fromRow(row: EventRow): LocalCalendarEvent {
  return LocalCalendarEventSchema.parse({
    id: row.id,
    title: row.title,
    start: row.start_iso,
    end: row.end_iso,
    timeZone: row.time_zone,
    description: row.description ?? undefined,
    source: row.source,
    locked: row.locked === 1,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? undefined,
  });
}

function toLegacyCalendarEvent(event: LocalCalendarEvent): CalendarEvent {
  return {
    id: event.id,
    calendarId: event.source === 'agent' ? LOCAL_AGENT_CALENDAR_ID : LOCAL_USER_CALENDAR_ID,
    title: event.title,
    start: event.start,
    end: event.end,
    timeZone: event.timeZone,
    description: event.description,
  };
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

  function loadAllActive(): LocalCalendarEvent[] {
    const rows = db.prepare('SELECT * FROM calendar_events WHERE deleted_at IS NULL').all() as EventRow[];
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
      .prepare('SELECT * FROM calendar_events WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id ASC')
      .all() as EventRow[];
    return rows.map(fromRow);
  }

  function getEvent(id: string): LocalCalendarEvent | undefined {
    const row = db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(id) as EventRow | undefined;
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

  function checkIdempotency(
    key: string,
    operation: 'create' | 'update',
    targetId: string | null,
    requestHash: string,
  ): LocalCalendarEvent | undefined {
    const existing = db
      .prepare(
        'SELECT operation, target_id, request_hash, approval_id, event_id FROM calendar_idempotency WHERE idempotency_key = ?',
      )
      .get(key) as IdempotencyRow | undefined;
    if (!existing) return undefined;
    if (
      existing.operation !== operation ||
      existing.target_id !== targetId ||
      existing.request_hash !== requestHash
    ) {
      throw new CalendarDomainError('idempotency_conflict', '幂等键已被其他操作或不同请求内容占用');
    }
    const found = getEvent(existing.event_id);
    if (!found) {
      throw new CalendarDomainError('idempotency_conflict', '幂等记录关联的日程不存在');
    }
    return found;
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

  function createAgentEvent(input: CreateStudyEventInput): LocalCalendarEvent {
    return runTx(() => {
      const requestHash = digestRequest({
        operation: 'create',
        title: input.title.trim(),
        start: input.start,
        end: input.end,
        timeZone: input.timeZone ?? DEFAULT_TIME_ZONE,
        description: input.description ?? null,
      });
      const replayed = checkIdempotency(input.idempotencyKey, 'create', null, requestHash);
      if (replayed) return replayed;

      const stamp = nowIso();
      const created = LocalCalendarEventSchema.parse({
        id: `agent-ev-${randomUUID()}`,
        title: input.title,
        start: input.start,
        end: input.end,
        timeZone: input.timeZone ?? DEFAULT_TIME_ZONE,
        description: input.description,
        source: 'agent',
        locked: false,
        version: 1,
        createdAt: stamp,
        updatedAt: stamp,
      });
      insertEvent(created);
      db.prepare(
        `INSERT INTO calendar_idempotency
          (idempotency_key, operation, target_id, request_hash, approval_id, event_id, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.idempotencyKey, 'create', null, requestHash, null, created.id, stamp);
      return created;
    });
  }

  function updateUnlockedAgentEvent(input: AgentUpdateEventInput): LocalCalendarEvent {
    const parsedApproval = CalendarUpdateApprovalSchema.safeParse(input.approval);
    if (!parsedApproval.success) {
      throw new CalendarDomainError('approval_required', 'Agent 修改日程前必须持有有效的用户确认凭证');
    }
    const approval = parsedApproval.data;

    return runTx(() => {
      const requestHash = digestRequest({
        operation: 'update',
        id: input.id,
        title: input.title ?? null,
        start: input.start ?? null,
        end: input.end ?? null,
        description: input.description ?? null,
        expectedVersion: input.expectedVersion,
        approvalId: approval.approvalId,
      });
      const replayed = checkIdempotency(input.idempotencyKey, 'update', input.id, requestHash);
      if (replayed) return replayed;

      const existing = getEvent(input.id);
      if (!existing) throw new CalendarDomainError('not_found', '日程不存在');
      if (existing.deletedAt) throw new CalendarDomainError('already_deleted', '日程已删除，Agent 无权恢复或修改');
      if (!canAgentMutateEvent(existing)) throw new CalendarDomainError('locked', '日程已锁定，Agent 无权修改');
      if (existing.version !== input.expectedVersion) {
        throw new CalendarDomainError('version_conflict', '日程版本已变化，请重新核对');
      }
      const stamp = nowIso();
      const updated = LocalCalendarEventSchema.parse({
        ...existing,
        title: input.title ?? existing.title,
        start: input.start ?? existing.start,
        end: input.end ?? existing.end,
        description: input.description ?? existing.description,
        version: existing.version + 1,
        updatedAt: stamp,
      });
      db.prepare(
        `UPDATE calendar_events
         SET title = ?, start_iso = ?, end_iso = ?, description = ?, version = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        updated.title,
        updated.start,
        updated.end,
        updated.description ?? null,
        updated.version,
        updated.updatedAt,
        updated.id,
      );
      db.prepare(
        `INSERT INTO calendar_idempotency
          (idempotency_key, operation, target_id, request_hash, approval_id, event_id, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.idempotencyKey, 'update', input.id, requestHash, approval.approvalId, updated.id, stamp);
      return updated;
    });
  }

  function asAgentPort(): AgentCalendarPort {
    return {
      listEvents: window => listEvents(window),
      createEvent: input => createAgentEvent(input),
      updateUnlockedEvent: input => updateUnlockedAgentEvent(input),
    };
  }

  function asPlanningPort(): PlanningCalendar {
    return {
      studyCalendarId: LOCAL_AGENT_CALENDAR_ID,
      async listPrimaryBusy(window) {
        return listEvents(window)
          .filter(event => event.source === 'user')
          .map(({start, end}) => ({start, end}));
      },
      async listStudyEvents(window) {
        return listEvents(window)
          .filter(event => event.source === 'agent')
          .map(toLegacyCalendarEvent);
      },
      async createStudyEvent(input) {
        const created = createAgentEvent(input);
        return {id: created.id};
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
    asPlanningPort,
    close: () => db.close(),
  };
}
