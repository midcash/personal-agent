import type {Plan, Slot} from './planning.ts';
import type {PlanningDecision} from './planning-channel.ts';
import type {CalendarEvent, HardPreferences} from './schemas.ts';

export type ModelMode = 'mock' | 'flash' | 'pro';
export type Fault = 'none' | 'reject' | 'lost' | 'lost-read';
export type Proposal = Omit<Plan, 'base' | 'slots' | 'contextToken'> & {
  slots: (Omit<Slot, 'key'> & {conflict: boolean})[];
};
export type LocalEvent = CalendarEvent & {
  source: 'user' | 'agent'; locked: boolean; parallel: boolean; version: number;
  taskId?: string; deleted: boolean; updatedAt: string;
};
export type LocalTask = {
  id: string; title: string; goal?: string; version: number;
  progress: 'unknown' | 'not-started' | 'partial' | 'done';
  remainingWork?: string; actualMinutes?: number; remainingMinutes?: number;
  pending: boolean;
};
/** The model's classification of a parallel pair. Only the server's matrix decides whether they fit together. */
export type ParallelFit = {host: 'seated' | 'walking' | 'other'; activity: 'listening' | 'reading' | 'other'};
export type ChangeItem = {
  id?: string; version?: number; taskId?: string; taskVersion?: number; title: string;
  fromStart?: string; fromEnd?: string; start: string; end: string;
  effort: 'deep'|'light'; parallelWith?: string; fit?: ParallelFit; extend?: boolean;
};
export type Adjustment = {
  id: string; reason: string; items: ChangeItem[];
  status: 'writing'|'offered'|'rejected'|'invalid'|'done'|'unresolved'|'closed';
  createdAt: string; appliedIds?: string[];
};
export type TaskChange = {
  requestId: string; id?: string; version?: number; title: string; goal?: string | null;
  progress?: LocalTask['progress']; remainingWork?: string; actualMinutes?: number|null; remainingMinutes?: number|null;
};
export type CalendarChange = {
  requestId: string; action: 'save' | 'delete' | 'restore'; id?: string; version?: number;
  title?: string; start?: string; end?: string; locked?: boolean; parallel?: boolean;
  taskId?: string | null; newTask?: string;
};
export type Agenda = {primary: LocalEvent[]; study: LocalEvent[]; events: LocalEvent[]; deleted: LocalEvent[]};
export type Summary = {
  id: string; title: string; model: ModelMode; updated: string;
  status?: Plan['status'];
};
/** A proposal reply carries its ID in proposal. Its text is the replacement reason, empty for a first offer. */
export type Exchange = {
  at?: string; kind?: 'review' | 'overlap' | 'task' | 'adjustment' | 'progress';
  adjustment?:string; reviewFrom?:string; reviewThrough?:string; resolved?: boolean;
  overlapReply?: {runId:string; answer:string};
  runId: string; user: string; text: string; proposal?: string;
  elapsedMs: number; writes: number; verified: number; model?: string; outcome: string;
};
export type SessionState = Summary & {
  adjustments: Adjustment[];
  tasks: LocalTask[]; development: boolean; reviewTime: string | null; revision: number;
  scenario?: string;
  fault: Fault;
  now: string;
  messages: Exchange[];
  plans: Proposal[];
  preferences: HardPreferences;
  soft: string[];
  calendar: Agenda;
};
export type Decision = PlanningDecision;
