import type {AdjustmentConstraint} from './adjustment-rules.ts';
import type {Adjustment, Agenda, LocalEvent, LocalTask, TaskChange} from './console-contracts.ts';
import type {HardPreferences} from './schemas.ts';

/** The calendar refused a request and changed nothing. Any other error leaves a write's outcome unknown. */
export class CalendarError extends Error {}

/**
 * The replanning agent's calendar. It reads, records task progress and unscheduled to-dos, and commits a
 * confirmed adjustment through its receipt. Editing, deleting, restoring and locking events stay with the owner.
 */
export interface ReplanningCalendar {
  agenda(): Agenda;
  tasks(): LocalTask[];
  history(id: string): LocalEvent[];
  saveProgress(changes: TaskChange[]): void;
  /** Creates an unscheduled task once per request ID. It never edits a task or creates an event. */
  saveTask(input: {requestId: string; title: string}): void;
  applyAdjustment(plan: Adjustment, approvalId: string, prefs: HardPreferences,
    constraints: ReadonlyMap<string, AdjustmentConstraint>): string[];
  findAdjustment(id: string): string[] | undefined;
  readAdjustment(id: string): LocalEvent[] | undefined;
}
