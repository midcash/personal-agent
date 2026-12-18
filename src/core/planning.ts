import {z} from 'zod';
import {addDays, DEFAULT_TIME_ZONE, instant, nowInDefaultZone, range, resolveWhen} from './calendar-time.ts';
import {HardPreferencesSchema, type HardPreferences, type CalendarEvent} from './schemas.ts';
import {deadlineClocks, PlanConstraints, reviewPreferences} from './planning-preferences.ts';
import type {BusyInterval, CalendarTimeWindow} from './ports.ts';

const label = z.string().trim().min(1).max(100).regex(/^[^\r\n<>]+$/);
const taskSchema = z.strictObject({
  title: label,
  output: label,
  minutes: z.int().min(1).max(120),
  effort: z.enum(['deep', 'light']),
});

// Only user-supplied preferences for this plan. No authorization, calendar IDs or event times.
export const IntentSchema = z.discriminatedUnion('kind', [
  z.strictObject({kind: z.literal('ask'), question: label}),
  z.strictObject({
    kind: z.literal('plan'),
    goal: label,
    day: z.string().regex(/^(今天|明天|后天|[本这下]?周[一二三四五六日天]|\d{4}-\d{2}-\d{2})$/),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    constraints: PlanConstraints.default({}),
    soft: z.array(label).max(5).default([]),
    tasks: z.array(taskSchema).min(1).max(8),
  }),
]);
type Intent = z.infer<typeof IntentSchema>;
export type Goal = Extract<Intent, {kind: 'plan'}>;
export type Slot = Goal['tasks'][number] & BusyInterval & {
  key: string;
  status: 'waiting' | 'pending' | 'verified' | 'rejected';
  eventId?: string;
};
export type CalendarSnapshot = {busy: BusyInterval[]; study: CalendarEvent[]};
export type Plan = {
  id: string;
  version: number;
  goal: Goal;
  deadline: string;
  preferences: HardPreferences;
  base: HardPreferences;
  contextToken?: {tasks:string;soft:string};
  slots: Slot[];
  status: 'offered' | 'invalid' | 'writing' | 'unresolved' | 'partial' | 'failed' | 'closed' | 'done';
};

// Replay is separate from operational state. Never copy chat, event bodies or provider errors.
export type Replay = {
  format: 1;
  at: string;
  operation: 'clarify' | 'model' | 'snapshot' | 'offer' | 'confirm' | 'reject' | 'stale' | 'create' | 'readback' | 'stop' | 'done' | 'error';
  version?: number;
  item?: number;
  deadline?: string;
  tasks?: {minutes: number; effort: string}[];
  limits?: HardPreferences;
  primary?: BusyInterval[];
  study?: BusyInterval[];
  slots?: (BusyInterval & {status: Slot['status']})[];
  usage?: {model: string; input: number; output: number};
  elapsedMs?: number;
  outcome?: string;
};

const minute = 60000;
const dateAt = (ms: number) => nowInDefaultZone(ms).slice(0, 10);
const midnight = (date: string) => instant(date + 'T00:00:00+08:00');

function dateTokens(source: string) {
  return source.match(/今天|明天|后天|[本这下]?周[一二三四五六日天]|\d{4}-\d{2}-\d{2}/g) ?? [];
}

/** Never infer permission from structured output. Resolve date evidence and per-plan overrides together. */
export function reviewGoal(goal: Goal, source: string, base: HardPreferences, previous?: Goal): Goal | string {
  const dates = dateTokens(source);
  if ((goal.day !== previous?.day && !dates.some(day => day === goal.day)) ||
      (goal.time !== previous?.time && !deadlineClocks(source).has(goal.time))) return '请明确截止日期和时刻，例如明天 18:00。';
  const checked = reviewPreferences(source, base, previous?.constraints ?? {}, goal.constraints);
  return typeof checked === 'string' ? checked : {...goal, constraints: checked};
}

export function needsClarification(goal: Goal, source: string, base: HardPreferences, previous?: Goal) {
  const reviewed = reviewGoal(goal, source, base, previous);
  return typeof reviewed === 'string' ? reviewed : undefined;
}

export function resolveDeadline(goal: Goal, now: number, reference = now): string {
  const today = dateAt(reference);
  const relative: Record<string, number> = {今天: 0, 明天: 1, 后天: 2};
  let date = goal.day;
  if (Object.hasOwn(relative, date)) date = addDays(today, relative[date]);
  else if (date.includes('周')) {
    const weekday = (new Date(today).getUTCDay() + 6) % 7;
    const target = '一二三四五六日'.indexOf(date.at(-1)!.replace('天', '日'));
    const next = date.startsWith('下') || (date.startsWith('周') && target < weekday);
    date = addDays(today, target - weekday + (next ? 7 : 0));
  }
  const result = resolveWhen({date, time: goal.time}, now);
  if (!result.ok || instant(result.start) <= now) throw new Error('请澄清截止日期和时间');
  return result.start;
}

/** Keep the calendar date when only the clock changes. Resolve relative words at the turn that supplied them. */
export function revisedDeadline(goal: Goal, now: number, turns: {user: string; at?: number}[], prior?: string) {
  const explicit = turns.findLast(turn => dateTokens(turn.user).some(day => day === goal.day));
  const keepDate = prior && /(?:日期|截止日|期限|截止时间)(?:保持)?不变/.test(turns.at(-1)?.user ?? '');
  if (explicit && !keepDate) {
    if (explicit.at === undefined) throw new Error('请重新确认截止日期');
    return resolveDeadline(goal, now, explicit.at);
  }
  if (!prior || instant(prior) <= now) throw new Error('请提供新的截止日期');
  return resolveDeadline({...goal, day: dateAt(instant(prior))}, now);
}

export function planWindow(now: number, deadline: string): CalendarTimeWindow {
  if (instant(deadline) <= now) throw new Error('排期已过期');
  // Only plan near-term work. Include a day either side for buffers and daily totals.
  const start = dateAt(now);
  const last = dateAt(Math.min(instant(deadline), midnight(addDays(start, 14)) - 1));
  return {startIso: nowInDefaultZone(midnight(addDays(start, -1))), endIso: nowInDefaultZone(midnight(addDays(last, 2)))};
}

export function planPreferences(base: HardPreferences, goal: Goal): HardPreferences {
  if (base.timeZone !== DEFAULT_TIME_ZONE) throw new Error('当前排期仅支持固定 UTC+8');
  return HardPreferencesSchema.parse({...base, ...goal.constraints});
}

function minutesAt(hhmm: string) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}
function inWindow(at: number, window: {start: string; end: string}) {
  const a = minutesAt(window.start), b = minutesAt(window.end);
  return a < b ? at >= a && at < b : at >= a || at < b;
}

// Use the same predicates for generating a slot and revalidating its exact approved times.
export function availability(now: number, deadline: string, prefs: HardPreferences, snapshot: CalendarSnapshot) {
  const busy = [...snapshot.busy, ...snapshot.study].map(e => range(e.start, e.end));
  const planned = snapshot.study.map(e => range(e.start, e.end));
  const buffer = prefs.bufferMinutes * minute;
  const limit = instant(deadline);
  const daily = new Map<number, number>();
  const allowed = new Map<string, number[]>();
  return (task: Goal['tasks'][number], start: number) => {
    const {minutes, effort} = task;
    const end = start + minutes * minute;
    // Windows and quiet hours are checked per whole minute, so a slot must start on one.
    if (start % minute || start < now || end > limit || minutes < prefs.slotMinMinutes || minutes > prefs.slotMaxMinutes) return false;
    const day = midnight(dateAt(start));
    const offset = (start - day) / minute;
    if (offset + minutes > 1440) return false;
    let mask = allowed.get(effort);
    if (!mask) {
      const windows = effort === 'deep' ? prefs.deepWorkWindows : [...prefs.deepWorkWindows, ...prefs.lightWindows];
      mask = [0];
      for (let i = 0; i < 1440; i++) {
        const valid = windows.some(w => inWindow(i, w)) && !inWindow(i, prefs.quietHours);
        mask.push(mask[i] + Number(!valid));
      }
      allowed.set(effort, mask);
    }
    if (mask[offset + minutes] !== mask[offset]) return false;
    const used = daily.get(day) ?? planned.reduce((sum, [a, b]) =>
      sum + Math.max(0, Math.min(day + 1440 * minute, b) - Math.max(day, a)) / minute, 0);
    daily.set(day, used);
    if (used + minutes > prefs.dailyCapMinutes || busy.some(([a, b]) => a < end + buffer && b > start - buffer)) return false;
    daily.set(day, used + minutes);
    return true;
  };
}

export function schedule(goal: Goal, now: number, deadline: string, prefs: HardPreferences, snapshot: CalendarSnapshot,
  newKey: () => string): Slot[] | undefined {
  const fits = availability(now, deadline, prefs, snapshot);
  const limit = Math.min(instant(deadline), midnight(addDays(dateAt(now), 14)));
  let start = Math.ceil(now / (5 * minute)) * 5 * minute;
  const slots: Slot[] = [];
  for (const task of goal.tasks) {
    while (start < limit && !fits(task, start)) start += 5 * minute;
    if (start >= limit) return;
    const end = start + task.minutes * minute;
    slots.push({...task, key: newKey(), start: nowInDefaultZone(start), end: nowInDefaultZone(end), status: 'waiting'});
    start = end + prefs.bufferMinutes * minute;
  }
  return slots;
}

export function stillFits(plan: Plan, now: number, snapshot: CalendarSnapshot) {
  const fits = availability(now, plan.deadline, plan.preferences, snapshot);
  let earliest = now;
  for (const slot of plan.slots) {
    if (slot.status === 'verified') continue; // already included in the fresh study calendar
    const [start, end] = range(slot.start, slot.end);
    if (slot.status !== 'waiting' || start < earliest || end - start !== slot.minutes * minute || !fits(slot, start)) return false;
    earliest = end + plan.preferences.bufferMinutes * minute;
  }
  return true;
}
