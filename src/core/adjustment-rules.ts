import {DEFAULT_TIME_ZONE, instant, nowInDefaultZone, range} from './calendar-time.ts';
import type {ChangeItem, LocalEvent, LocalTask} from './console-contracts.ts';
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

export function compatibleParallel(host: string, activity: string, effort: ChangeItem['effort'], goal?: AdjustmentConstraint) {
  if (/驾驶|开车|机动车|电动车|会议|通话|面试|骑车|骑行|开会|打电话|游泳|跑步|健身|做饭/.test(host + activity)) return false;
  const audio = /听播客|听有声书|听音频/.test(activity);
  const quiet = /学习|阅读|复习|看书|背单词|读书|研究|研读|预习|笔记|资料|文献|文档|单词|练习|作业|课程/.test(activity);
  if (/散步|步行/.test(host)) return effort === 'light' && audio && !quiet;
  return /动车|高铁|火车|列车|乘车/.test(host) && (quiet || audio || goal?.effort === 'light');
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
        !compatibleParallel(host.title, item.title, item.effort, goal)) return false;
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
