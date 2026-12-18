import {randomUUID} from 'node:crypto';
import {DEFAULT_TIME_ZONE, range} from '../core/calendar-time.ts';
import type {CalendarTimeWindow, CreateStudyEventInput, PlanningCalendar} from '../core/ports.ts';
import {CalendarEventSchema, type CalendarEvent} from '../core/schemas.ts';

function listEventsInWindow(events: Iterable<CalendarEvent>, window: CalendarTimeWindow): CalendarEvent[] {
  const [winStart, winEnd] = range(window.startIso, window.endIso);
  const snapshots: CalendarEvent[] = [];
  for (const event of events) {
    const [evStart, evEnd] = range(event.start, event.end);
    if (evStart < winEnd && evEnd > winStart) snapshots.push({...event});
  }
  return snapshots;
}

/**
 * In-memory calendar for the Console and offline checks. Only fixtures can seed the primary calendar,
 * which the agent reads only. Every mutation targets studyCalendarId and honors idempotencyKey.
 */
export class MemoryCalendar implements PlanningCalendar {
  readonly primaryCalendarId: string;
  readonly studyCalendarId: string;
  private readonly primaryEvents = new Map<string, CalendarEvent>();
  private readonly studyEvents = new Map<string, CalendarEvent>();
  private readonly idempotencyCache = new Map<string, CalendarEvent | 'DELETED'>();

  constructor(primaryCalendarId = 'primary', studyCalendarId = 'ai-study-schedule') {
    this.primaryCalendarId = primaryCalendarId;
    this.studyCalendarId = studyCalendarId;
  }

  /** Test helper to simulate external meetings arriving in the user's read-only primary calendar. */
  seedPrimaryEvent(event: Omit<CalendarEvent, 'calendarId'>): CalendarEvent {
    const valid = CalendarEventSchema.parse({...event, calendarId: this.primaryCalendarId});
    this.primaryEvents.set(valid.id, valid);
    return {...valid};
  }

  async listPrimaryEvents(window: CalendarTimeWindow): Promise<CalendarEvent[]> {
    return listEventsInWindow(this.primaryEvents.values(), window);
  }

  async listPrimaryBusy(window: CalendarTimeWindow) {
    return (await this.listPrimaryEvents(window)).map(({start, end}) => ({start, end}));
  }

  async listStudyEvents(window: CalendarTimeWindow): Promise<CalendarEvent[]> {
    return listEventsInWindow(this.studyEvents.values(), window);
  }

  async createStudyEvent(input: CreateStudyEventInput): Promise<CalendarEvent> {
    const cached = this.idempotencyCache.get(input.idempotencyKey);
    if (cached && cached !== 'DELETED') return {...cached};

    const created = CalendarEventSchema.parse({
      id: `study-ev-${randomUUID().slice(0, 8)}`,
      calendarId: this.studyCalendarId,
      title: input.title,
      start: input.start,
      end: input.end,
      timeZone: input.timeZone ?? DEFAULT_TIME_ZONE,
      description: input.description,
    });
    this.studyEvents.set(created.id, created);
    this.idempotencyCache.set(input.idempotencyKey, created);
    return {...created};
  }

  async updateStudyEvent(
    eventId: string,
    patch: Partial<Pick<CreateStudyEventInput, 'title' | 'start' | 'end' | 'description'>>,
    idempotencyKey: string,
  ): Promise<CalendarEvent> {
    const cached = this.idempotencyCache.get(idempotencyKey);
    if (cached && cached !== 'DELETED') return {...cached};

    if (this.primaryEvents.has(eventId)) {
      throw new Error('Forbidden: cannot mutate events in the read-only primary calendar');
    }
    const existing = this.studyEvents.get(eventId);
    if (!existing) throw new Error(`Study calendar event not found: ${eventId}`);

    const updated = CalendarEventSchema.parse({
      ...existing,
      title: patch.title ?? existing.title,
      start: patch.start ?? existing.start,
      end: patch.end ?? existing.end,
      description: patch.description ?? existing.description,
    });
    this.studyEvents.set(eventId, updated);
    this.idempotencyCache.set(idempotencyKey, updated);
    return {...updated};
  }

  async deleteStudyEvent(eventId: string, idempotencyKey: string): Promise<void> {
    if (this.idempotencyCache.get(idempotencyKey) === 'DELETED') return;
    if (this.primaryEvents.has(eventId)) {
      throw new Error('Forbidden: cannot delete events from the read-only primary calendar');
    }
    this.studyEvents.delete(eventId);
    this.idempotencyCache.set(idempotencyKey, 'DELETED');
  }
}
