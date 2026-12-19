import {z} from 'zod';
import {DEFAULT_TIME_ZONE, instant, nowInDefaultZone, range} from './calendar-time.ts';
import type {CalendarTimeWindow, CreateStudyEventInput} from './ports.ts';

type CalendarErrorCode =
  | 'not_found'
  | 'locked'
  | 'version_conflict'
  | 'already_deleted'
  | 'not_deleted'
  | 'invalid_interval'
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

type CalendarUpdateApproval = z.infer<typeof CalendarUpdateApprovalSchema>;

export interface AgentUpdateEventInput {
  readonly id: string;
  readonly title?: string;
  readonly start?: string;
  readonly end?: string;
  readonly description?: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  /** Explicit user confirmation receipt required before an Agent update can commit. */
  readonly approval: CalendarUpdateApproval;
}

/**
 * Minimal-privilege calendar port exposed to control-plane / Agent layers.
 * Agents can query, idempotently create unlocked events, and apply user-approved updates to unlocked events.
 * Agents cannot delete, restore, lock, or unlock events.
 */
export interface AgentCalendarPort {
  listEvents(window: CalendarTimeWindow): LocalCalendarEvent[];
  createEvent(input: CreateStudyEventInput): LocalCalendarEvent;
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
