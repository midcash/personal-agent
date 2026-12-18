import {DEFAULT_TIME_ZONE, instant, nowInDefaultZone, range} from './calendar-time.ts';
import type {ChangeItem, LocalEvent, LocalTask, ParallelFit} from './console-contracts.ts';
import {availability} from './planning.ts';
import type {HardPreferences} from './schemas.ts';

const minute = 60_000;
export type AdjustmentConstraint = {
  deadline: string;
  effort: ChangeItem['effort'];
  preferences: HardPreferences;
};
type ValidationContext = {
  goal?: AdjustmentConstraint;
  task?: Pick<LocalTask, 'progress' | 'actualMinutes'>;
  items?: readonly ChangeItem[];
};

// DAY-02: at a scheduled handoff the preceding task can still be in progress.
// Only the affected, unexecuted follower in that extension can cross its old start.
function followsExtension(item: ChangeItem, now: number, {task, items}: ValidationContext) {
  const first = items?.[0];
  if (!first?.extend || !first.id || !first.fromEnd || !items?.includes(item) || !item.fromStart || !item.fromEnd) return false;
  if (!task || task.progress === 'partial' || task.progress === 'done' || task.actualMinutes) return false;
  const from = instant(item.fromStart), until = instant(item.fromEnd);
  return instant(first.fromEnd) <= from && from < instant(first.end) && now < instant(first.end) && now < until &&
    instant(item.start) >= instant(first.end) && instant(item.end) - instant(item.start) === until - from;
}

// The model only classifies the pair. A seated passenger can read or listen; a walker may only listen to light
// material. Driving, meetings, exercise and anything else that needs the body, voice or attention never fit.
export function compatibleParallel({host, activity}: ParallelFit, effort: ChangeItem['effort']) {
  if (host === 'seated') return activity !== 'other';
  return host === 'walking' && activity === 'listening' && effort === 'light';
}

// Validate against the *resulting* schedule, not the slots a chain of moves vacates.
// Only an extension may keep a past start; it must still leave time to work.
export function fitsAdjustment(item: ChangeItem, others: readonly LocalEvent[], now: number, prefs: HardPreferences,
  context: ValidationContext = {}): boolean {
  const {goal, task} = context;
  if (task?.progress === 'done') return false;
  if (goal && (item.effort !== goal.effort || instant(item.end) > instant(goal.deadline))) return false;
  if (item.id && !item.extend) {
    if (!item.fromStart || !item.fromEnd) return false;
    if (instant(item.fromStart) <= now && !followsExtension(item, now, context)) return false;
  }
  if (item.parallelWith !== undefined) {
    const host = others.find(e => e.id === item.parallelWith);
    if (!host?.parallel || host.deleted || host.id === item.id || (item.taskId && host.taskId === item.taskId) ||
        !item.fit || !compatibleParallel(item.fit, item.effort)) return false;
  }
  return fitsPreferences(item, others, now, prefs) && (!goal || fitsPreferences(item, others, now, goal.preferences));
}

function fitsPreferences(item: ChangeItem, others: readonly LocalEvent[], now: number, prefs: HardPreferences) {
  if (prefs.timeZone !== DEFAULT_TIME_ZONE) return false;
  const start = instant(item.start), end = instant(item.end);
  if (start % minute || end % minute || end <= start || end <= now) return false;
  if (item.extend) {
    if (!item.id || !item.fromStart || !item.fromEnd || start !== instant(item.fromStart) || end <= instant(item.fromEnd)) return false;
  } else if (start < now) return false;

  const active = others.filter(e => !e.deleted && e.id !== item.id);
  const minutes = (end - start) / minute;
  // Only task-linked work counts towards the daily cap. A new parallel slot
  // creates a task even when it doesn't yet have a task ID.
  let cap = prefs.dailyCapMinutes;
  if (item.id && !item.taskId) cap += minutes;
  if (item.parallelWith !== undefined) {
    const host = active.find(e => e.id === item.parallelWith);
    if (!host) return false;
    const [a, b] = range(host.start, host.end);
    if (start < a || end > b) return false;
    // The host is exempt only from the overlap/buffer test, never from work limits.
    if (host.taskId) {
      const day = instant(nowInDefaultZone(start).slice(0, 10) + 'T00:00:00+08:00');
      cap -= (Math.min(b, day + 1440 * minute) - Math.max(a, day)) / minute;
    }
  }
  const restricted = active.filter(e => e.id !== item.parallelWith);
  const fits = availability(item.extend ? start : now, item.end, {...prefs, dailyCapMinutes: cap}, {
    study: restricted.filter(e => e.taskId), busy: restricted.filter(e => !e.taskId),
  });
  return fits({title: item.title, output: '', effort: item.effort, minutes}, start);
}
