import type {Plan, Slot} from './planning.ts';
import type {CalendarEvent, HardPreferences} from './schemas.ts';

export type ModelMode = 'mock' | 'flash' | 'pro';
export type Fault = 'none' | 'reject' | 'lost' | 'lost-read';
export type Proposal = Omit<Plan, 'base' | 'slots'> & {
  slots: (Omit<Slot, 'key'> & {conflict: boolean})[];
};
export type Agenda = {primary: CalendarEvent[]; study: CalendarEvent[]};
export type Summary = {
  id: string; title: string; model: ModelMode; updated: string;
  status?: Plan['status'];
};
export type Exchange = {
  runId: string; user: string; text: string; proposal?: string;
  elapsedMs: number; writes: number; verified: number; model?: string; outcome: string;
};
export type SessionState = Summary & {
  scenario?: string;
  fault: Fault;
  now: string;
  messages: Exchange[];
  plans: Proposal[];
  preferences: HardPreferences;
  soft: string[];
  calendar: Agenda;
};
export type Decision = {proposalId: string; version: number; action: 'confirm' | 'reject'};
