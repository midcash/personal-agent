import type {LocalCalendarEvent} from './calendar.ts';
import type {Plan, Slot} from './planning.ts';
import type {PlanningDecision} from './planning-channel.ts';
import type {CalendarEvent, HardPreferences} from './schemas.ts';

export type ConsoleMode = 'personal' | 'dev';
export type ModelMode = 'mock' | 'flash' | 'pro';
export type Fault = 'none' | 'reject' | 'lost' | 'lost-read';
export type LocalEvent = LocalCalendarEvent;
export type Proposal = Omit<Plan, 'base' | 'slots'> & {
  slots: (Omit<Slot, 'key'> & {conflict: boolean})[];
};
export type Agenda = {
  events: LocalEvent[];
  deleted: LocalEvent[];
  primary: CalendarEvent[];
  study: CalendarEvent[];
};
export type Summary = {
  id: string; title: string; model: ModelMode; updated: string;
  status?: Plan['status'];
};
/** A proposal reply carries its ID in proposal. Its text is the replacement reason, empty for a first offer. */
export type Exchange = {
  runId: string; user: string; text: string; proposal?: string;
  elapsedMs: number; writes: number; verified: number; model?: string; outcome: string;
};
export type SessionState = Summary & {
  mode: ConsoleMode;
  scenario?: string;
  fault: Fault;
  now: string;
  messages: Exchange[];
  plans: Proposal[];
  preferences: HardPreferences;
  soft: string[];
  calendar: Agenda;
  overlaps?: string[];
  modelError?: string;
};
export type Decision = PlanningDecision;
