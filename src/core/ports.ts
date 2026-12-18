import type {Storage} from '@earendil-works/pi-durable';
import type {CalendarEvent} from './schemas.ts';

export interface CalendarTimeWindow {
  readonly startIso: string;
  readonly endIso: string;
}

export interface CreateStudyEventInput {
  readonly task?: {id: string; title: string; goal: string};
  readonly title: string;
  readonly start: string;
  readonly end: string;
  readonly timeZone?: string;
  readonly description?: string;
  readonly idempotencyKey: string;
}

/** PR A cannot mutate existing events or select the calendar at call time. */
export interface PlanningCalendar {
  readonly contextToken?: () => {tasks:string;soft:string};
  readonly studyCalendarId: string;
  listPrimaryBusy(window: CalendarTimeWindow): Promise<BusyInterval[]>;
  listStudyEvents(window: CalendarTimeWindow): Promise<CalendarEvent[]>;
  /** Rejection must be explicit. A transport failure leaves the outcome unknown. */
  createStudyEvent(input: CreateStudyEventInput): Promise<{id: string} | {rejected: true}>;
}

export type BusyInterval = Pick<CalendarEvent, 'start' | 'end'>;

/** Opens the Harness session storage. Tests inject failing adapters to check cleanup. */
export interface DurableRuntimeAdapter {
  openStorage(): Promise<Storage>;
  /** Release adapter resources. The Harness owns the opened Storage. */
  close(): Promise<void>;
}
