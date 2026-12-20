import {z} from 'zod';
import {DEFAULT_TIME_ZONE, instant, nowInDefaultZone, range} from './calendar-time.ts';
import type {CalendarTimeWindow} from './ports.ts';

type CalendarErrorCode =
  | 'not_found'
  | 'locked'
  | 'version_conflict'
  | 'already_deleted'
  | 'not_deleted'
  | 'invalid_interval'
  | 'invalid_batch'
  | 'overlap'
  | 'rejected'
  | 'approval_required'
  | 'idempotency_conflict';

export class CalendarDomainError extends Error {
  readonly code: CalendarErrorCode;
  constructor(code: CalendarErrorCode, message: string) {
    super(message);
    this.name = 'CalendarDomainError';
    this.code = code;
  }
}

const TimeZoneSchema = z.string().refine(timeZone => {
  if (/^[+-]/.test(timeZone)) return false;
  try {
    Intl.DateTimeFormat('en', {timeZone});
    return true;
  } catch {
    return false;
  }
}, 'Expected an IANA time zone').default(DEFAULT_TIME_ZONE);

export const LocalCalendarEventSchema = z.object({
  id: z.string().min(1),
  title: z.string().trim().min(1).max(120),
  start: z.string(),
  end: z.string(),
  timeZone: TimeZoneSchema,
  description: z.string().max(1000).optional(),
  source: z.enum(['user', 'agent']),
  locked: z.boolean(),
  version: z.number().int().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  deletedAt: z.string().min(1).optional(),
}).superRefine(({start, end}, ctx) => {
  try {
    range(start, end);
  } catch (error) {
    ctx.addIssue({code: 'custom', message: error instanceof Error ? error.message : '日期时间无效'});
  }
});

export type LocalCalendarEvent = z.infer<typeof LocalCalendarEventSchema>;

export const CalendarUpdateApprovalSchema = z.strictObject({
  approvalId: z.string().trim().min(1).max(120),
  confirmedAt: z.string().refine(value => {
    try {
      instant(value);
      return true;
    } catch {
      return false;
    }
  }, 'Expected a valid confirmedAt timestamp with offset'),
});

const eventFields = {
  title: z.string().trim().min(1).max(120),
  start: z.string(),
  end: z.string(),
  description: z.string().max(1000).optional(),
};

// A model may suggest values only. IDs of new events, locks and receipts are server-owned.
export const CalendarChangesSchema = z.array(z.discriminatedUnion('kind', [
  z.strictObject({kind: z.literal('create'), ...eventFields}),
  z.strictObject({
    kind: z.literal('update'),
    id: z.string().min(1),
    expectedVersion: z.int().positive(),
    ...eventFields,
  }),
])).min(1).max(8);

export type CalendarChange = z.infer<typeof CalendarChangesSchema>[number];

interface ApprovedRequest {
  readonly idempotencyKey: string;
  readonly approval: z.infer<typeof CalendarUpdateApprovalSchema>;
}

export interface CalendarBatch extends ApprovedRequest {
  readonly changes: CalendarChange[];
}

type AgentCreateEventInput = ApprovedRequest & Omit<Extract<CalendarChange, {kind: 'create'}>, 'kind'>;

interface AgentUpdateEventInput extends ApprovedRequest {
  readonly id: string;
  readonly title?: string;
  readonly start?: string;
  readonly end?: string;
  readonly description?: string;
  readonly expectedVersion: number;
}

/**
 * Minimal-privilege calendar port exposed to control-plane / Agent layers.
 * Only the server-side confirmation handler may apply changes. All writes require a receipt.
 * Agents cannot delete, restore, lock, or unlock events.
 */
export interface AgentCalendarPort {
  listEvents(window: CalendarTimeWindow): LocalCalendarEvent[];
  getEvent(id: string): LocalCalendarEvent | undefined;
  applyBatch(input: CalendarBatch): LocalCalendarEvent[];
  readBatch(input: CalendarBatch): LocalCalendarEvent[] | undefined;
  createEvent(input: AgentCreateEventInput): LocalCalendarEvent;
  updateUnlockedEvent(input: AgentUpdateEventInput): LocalCalendarEvent;
}

/** Half-open interval overlap check: [aStart, aEnd) intersects [bStart, bEnd). */
export function intervalsOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  const [a0, a1] = range(aStart, aEnd);
  const [b0, b1] = range(bStart, bEnd);
  return a0 < b1 && b0 < a1;
}

/** Return IDs of active (non-deleted) events overlapping candidate, excluding candidate.id itself. */
export function findOverlappingEvents(
  candidate: {readonly id?: string; readonly start: string; readonly end: string},
  events: readonly Pick<LocalCalendarEvent, 'id' | 'start' | 'end' | 'deletedAt'>[],
): string[] {
  range(candidate.start, candidate.end);
  const ids: string[] = [];
  for (const event of events) {
    if (event.deletedAt || event.id === candidate.id) continue;
    if (intervalsOverlap(candidate.start, candidate.end, event.start, event.end)) ids.push(event.id);
  }
  return ids;
}

/** Deterministic guard: an Agent may only mutate active, unlocked events. */
export function canAgentMutateEvent(event: Pick<LocalCalendarEvent, 'locked' | 'deletedAt'>): boolean {
  return !event.locked && !event.deletedAt;
}

/** Normalize and verify a same-day UTC+8 interval within [1900, 2200). */
export function validateSameDayInterval(start: string, end: string): [string, string] {
  try {
    range(start, end);
    const normalizedStart = nowInDefaultZone(instant(start));
    const normalizedEnd = nowInDefaultZone(instant(end));
    if (
      normalizedStart.slice(0, 10) !== normalizedEnd.slice(0, 10) ||
      normalizedStart < '1900' ||
      normalizedEnd >= '2200'
    ) {
      throw new Error('same-day');
    }
    return [normalizedStart, normalizedEnd];
  } catch {
    throw new CalendarDomainError('invalid_interval', '请选择同一天的有效起止时间');
  }
}

/** Validate the final calendar, not transient overlaps while moving several events. */
export function assertBatchFits(changes: CalendarChange[], events: LocalCalendarEvent[], now: number): void {
  if (!CalendarChangesSchema.safeParse(changes).success) {
    throw new CalendarDomainError('invalid_batch', '请提交 1 到 8 项合法的日程变更');
  }
  const targets = new Set<string>();
  for (const change of changes) {
    validateSameDayInterval(change.start, change.end);
    // The confirmation card displays the supplied wall clock as UTC+8.
    if (!change.start.endsWith('+08:00') || !change.end.endsWith('+08:00')) {
      throw new CalendarDomainError('invalid_interval', '请使用带 +08:00 偏移的日程时间');
    }
    const [start, end] = range(change.start, change.end);
    if (!Number.isFinite(now) || start <= now || start % 60_000 || end % 60_000) {
      throw new CalendarDomainError('invalid_interval', '请选择未来的整分钟时段');
    }
    if (change.kind === 'create') continue;
    if (targets.has(change.id)) throw new CalendarDomainError('invalid_batch', '同一日程不能重复修改');
    const event = events.find(item => item.id === change.id);
    if (!event) throw new CalendarDomainError('not_found', '日程不存在');
    if (event.deletedAt) throw new CalendarDomainError('already_deleted', '日程已删除');
    if (!canAgentMutateEvent(event)) throw new CalendarDomainError('locked', '日程已锁定，Agent 无权修改');
    if (event.version !== change.expectedVersion) throw new CalendarDomainError('version_conflict', '日程版本已变化');
    targets.add(change.id);
  }

  const occupied: Pick<CalendarChange, 'start' | 'end'>[] = events.filter(e => !e.deletedAt && !targets.has(e.id));
  for (const change of changes) {
    if (occupied.some(e => intervalsOverlap(change.start, change.end, e.start, e.end))) {
      throw new CalendarDomainError('overlap', '变更后的日程存在时间冲突，请重新规划');
    }
    occupied.push(change);
  }
}
