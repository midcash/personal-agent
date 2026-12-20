import type {CalendarChange, LocalCalendarEvent} from './calendar.ts';
import type {Plan} from './planning.ts';
import type {CalendarEvent, HardPreferences} from './schemas.ts';

export type ConsoleMode = 'personal' | 'dev';
export type ModelMode = 'mock' | 'flash' | 'pro';
export type Fault = 'none' | 'reject' | 'lost' | 'lost-read';
export type LocalEvent = LocalCalendarEvent;
export type Proposal = Pick<Plan, 'id' | 'version' | 'summary' | 'deadline' | 'status'> & {
  changes: (CalendarChange & {before?: LocalEvent; eventId?: string; conflict: boolean})[];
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
export type Exchange = {
  runId: string; user: string; text: string; proposal?: string;
  elapsedMs: number; writes: number; verified: number; model?: string; tools?: string[]; outcome: string;
};
export type SessionState = Summary & {
  mode: ConsoleMode;
  scenario?: string;
  fault: Fault;
  now: string;
  messages: Exchange[];
  plans: Proposal[];
  preferences?: HardPreferences;
  soft: string[];
  calendar: Agenda;
  overlaps?: string[];
  modelError?: string;
};
export type Decision = {
  proposalId: string;
  version: number;
  action: 'confirm' | 'reject' | 'verify' | 'close';
};
