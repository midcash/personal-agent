import type {Storage, Wake} from '@earendil-works/pi-durable';
import type {
  CalendarEvent,
  MasteredItem,
  SearchHit,
  ToLearnItem,
  ToLearnStatus,
} from './schemas.ts';

export interface CalendarTimeWindow {
  readonly startIso: string;
  readonly endIso: string;
}

export interface CreateStudyEventInput {
  readonly title: string;
  readonly start: string;
  readonly end: string;
  readonly timeZone?: string;
  readonly description?: string;
  readonly idempotencyKey: string;
}

/** PR A cannot mutate existing events or select the calendar at call time. */
export interface PlanningCalendar {
  readonly studyCalendarId: string;
  listPrimaryBusy(window: CalendarTimeWindow): Promise<BusyInterval[]>;
  listStudyEvents(window: CalendarTimeWindow): Promise<CalendarEvent[]>;
  /** Rejection must be explicit. A transport failure leaves the outcome unknown. */
  createStudyEvent(input: CreateStudyEventInput): Promise<{id: string} | {rejected: true}>;
}

export type BusyInterval = Pick<CalendarEvent, 'start' | 'end'>;

/**
 * Feishu Calendar contract enforcing strict privilege separation:
 * primary calendar is read-only; mutations are physically bound to the dedicated AI Study sub-calendar.
 */
export interface FeishuCalendarPort {
  readonly primaryCalendarId: string;
  readonly studyCalendarId: string;
  listPrimaryEvents(window: CalendarTimeWindow): Promise<CalendarEvent[]>;
  listStudyEvents(window: CalendarTimeWindow): Promise<CalendarEvent[]>;
  createStudyEvent(input: CreateStudyEventInput): Promise<CalendarEvent>;
  updateStudyEvent(
    eventId: string,
    patch: Partial<Pick<CreateStudyEventInput, 'title' | 'start' | 'end' | 'description'>>,
    idempotencyKey: string,
  ): Promise<CalendarEvent>;
  deleteStudyEvent(eventId: string, idempotencyKey: string): Promise<void>;
}

export interface CardActionButton {
  readonly label: string;
  readonly actionType: string;
  readonly taskId: string;
  readonly stateVersion: number;
  readonly payload?: Record<string, string>;
}

export interface FeishuCardMessage {
  readonly title: string;
  readonly focusBadge?: string;
  readonly bodyMarkdown: string;
  readonly actions?: readonly CardActionButton[];
}

export type FeishuInboundEvent = {
  readonly eventId: string;
  readonly senderId: string;
  readonly receivedAt: string;
} & (
  | {readonly kind: 'text_message'; readonly text: string; readonly action?: never}
  | {readonly kind: 'card_action'; readonly action: Omit<CardActionButton, 'label'>; readonly text?: never}
);

export interface FeishuMessagingPort {
  sendText(recipientId: string, text: string, idempotencyKey: string): Promise<{messageId: string}>;
  sendCard(recipientId: string, card: FeishuCardMessage, idempotencyKey: string): Promise<{messageId: string}>;
  subscribe(handler: (event: FeishuInboundEvent) => Promise<void>): Promise<() => Promise<void>>;
}

export interface CreateToLearnInput {
  readonly topic: string;
  readonly difficulty: ToLearnItem['difficulty'];
  readonly estMinutes: number;
  readonly prerequisites?: readonly string[];
  readonly goalGroup?: string;
}

export interface UpsertMasteredInput {
  readonly topic: string;
  readonly sourceTopicId: string;
  readonly feynmanNotes: string;
  readonly references: readonly string[];
  readonly masteredAt: string;
}

/** Notion dual-database contract (backed by Notion MCP in real mode or Mock in offline mode). */
export interface NotionKnowledgePort {
  listToLearn(): Promise<ToLearnItem[]>;
  listMastered(): Promise<MasteredItem[]>;
  createToLearn(input: CreateToLearnInput, idempotencyKey: string): Promise<ToLearnItem>;
  updateToLearnStatus(
    topicId: string,
    status: ToLearnStatus,
    calendarEventId: string | undefined,
    idempotencyKey: string,
  ): Promise<ToLearnItem>;
  upsertMastered(input: UpsertMasteredInput, idempotencyKey: string): Promise<MasteredItem>;
}

export interface SearchQueryInput {
  readonly query: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface SearchResponse {
  readonly provider: 'tavily' | 'web_tools';
  readonly degraded: boolean;
  readonly degradedReason?: string;
  readonly hits: SearchHit[];
}

export interface SearchProviderPort {
  search(input: SearchQueryInput): Promise<SearchResponse>;
}

/**
 * Storage/Alarm abstraction keeping Local-First SQLite default while allowing
 * zero-business-logic migration to Cloudflare Durable Objects.
 */
export interface DurableRuntimeAdapter {
  readonly kind: 'local-sqlite' | 'cloudflare-do';
  openStorage(): Promise<Storage>;
  /**
   * Omit to keep pi-durable's local timers. External runtimes arm/cancel their
   * alarm from this snapshot and call Harness.resume() when the alarm fires.
   */
  onWake?(wake: Wake): void;
  /** Release adapter resources. The Harness owns the opened Storage. */
  close(): Promise<void>;
}
