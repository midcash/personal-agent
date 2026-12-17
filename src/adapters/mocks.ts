import {randomUUID} from 'node:crypto';
import {DEFAULT_TIME_ZONE, range} from '../core/calendar-time.ts';
import type {
  CalendarTimeWindow,
  CreateStudyEventInput,
  FeishuCalendarPort,
  FeishuCardMessage,
  FeishuInboundEvent,
  FeishuMessagingPort,
} from '../core/ports.ts';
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
 * In-memory Feishu Calendar mock preserving the exact production security invariant:
 * primary calendar can only be seeded by test fixtures and read by the agent;
 * all mutating operations target studyCalendarId exclusively and honor idempotencyKey.
 */
export class MockFeishuCalendarAdapter implements FeishuCalendarPort {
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

export interface SentFeishuRecord {
  readonly messageId: string;
  readonly recipientId: string;
  readonly kind: 'text' | 'card';
  readonly text?: string;
  readonly card?: FeishuCardMessage;
  readonly idempotencyKey: string;
}

export class MockFeishuMessagingAdapter implements FeishuMessagingPort {
  readonly sent: SentFeishuRecord[] = [];
  private readonly idempotencyMap = new Map<string, string>();
  private readonly subscribers = new Set<(event: FeishuInboundEvent) => Promise<void>>();

  async sendText(recipientId: string, text: string, idempotencyKey: string): Promise<{messageId: string}> {
    const existing = this.idempotencyMap.get(idempotencyKey);
    if (existing) return {messageId: existing};
    const messageId = `msg-${randomUUID().slice(0, 8)}`;
    this.idempotencyMap.set(idempotencyKey, messageId);
    this.sent.push({messageId, recipientId, kind: 'text', text, idempotencyKey});
    return {messageId};
  }

  async sendCard(
    recipientId: string,
    card: FeishuCardMessage,
    idempotencyKey: string,
  ): Promise<{messageId: string}> {
    const existing = this.idempotencyMap.get(idempotencyKey);
    if (existing) return {messageId: existing};
    const messageId = `card-${randomUUID().slice(0, 8)}`;
    this.idempotencyMap.set(idempotencyKey, messageId);
    this.sent.push({messageId, recipientId, kind: 'card', card, idempotencyKey});
    return {messageId};
  }

  async subscribe(handler: (event: FeishuInboundEvent) => Promise<void>): Promise<() => Promise<void>> {
    this.subscribers.add(handler);
    return async () => {
      this.subscribers.delete(handler);
    };
  }

  /** Test helper simulating an inbound Feishu WS message or card callback. */
  async emitInbound(event: FeishuInboundEvent): Promise<void> {
    for (const handler of this.subscribers) {
      await handler(event);
    }
  }
}
