import {DEFAULT_TIME_ZONE, instant, nowInDefaultZone, range} from './calendar-time.ts';
import type {ChangeItem, LocalEvent} from './console-contracts.ts';
import {availability} from './planning.ts';
import type {HardPreferences} from './schemas.ts';

const minute = 60_000;

// Validate against the *resulting* schedule, not the slots a chain of moves vacates.
// Only an extension may keep a past start; it must still leave time to work.
export function fitsAdjustment(item: ChangeItem, others: readonly LocalEvent[], now: number, prefs: HardPreferences): boolean {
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
    if (!host?.parallel || (item.taskId && host.taskId === item.taskId)) return false;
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
