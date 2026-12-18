import {randomUUID} from 'node:crypto';
import {DEFAULT_TIME_ZONE, range} from '../src/core/calendar-time.ts';
import type {CalendarTimeWindow, CreateStudyEventInput, PlanningCalendar} from '../src/core/ports.ts';
import {CalendarEventSchema, type CalendarEvent} from '../src/core/schemas.ts';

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
 * In-memory calendar for port tests and the opt-in planning check. The Console uses the local calendar.
 * Only fixtures can seed the primary calendar, which the agent reads only. Every mutation targets studyCalendarId and honors idempotencyKey.
 */
export class MemoryCalendar implements PlanningCalendar {
  readonly primaryCalendarId: string;
  readonly studyCalendarId: string;
  private readonly primaryEvents = new Map<string, CalendarEvent>();
  private readonly studyEvents = new Map<string, CalendarEvent>();
  private readonly idempotencyCache = new Map<string, CalendarEvent>();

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
    if (cached) return {...cached};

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
}
