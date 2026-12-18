import fc from 'fast-check';
import {describe, expect, test} from 'vitest';
import {compatibleParallel, fitsAdjustment, type AdjustmentConstraint} from '../src/core/adjustment-rules.ts';
import {addDays, nowInDefaultZone} from '../src/core/calendar-time.ts';
import type {ChangeItem, LocalEvent, LocalTask, ParallelFit} from '../src/core/console-contracts.ts';
import {continueTomorrow, handleOverlap, parallel, shiftDay, type Situation, type Suggestion} from '../src/core/replanning.ts';
import {DEFAULT_HARD_PREFERENCES, type HardPreferences} from '../src/core/schemas.ts';
import {pbtParams} from './pbt-config.ts';

// Each oracle restates a documented rule (CAL-03, CAL-06, CAL-07, DAY-02, PLAN-01) without calling the code under test.

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const TODAY = '2026-12-18';
const BASE = Date.parse(TODAY + 'T00:00:00+08:00');
const iso = nowInDefaultZone;
const ms = (value: string) => Date.parse(value);
const dayOf = (t: number) => BASE + Math.floor((t - BASE) / DAY) * DAY;
const clock = (minutes: number) => String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');
const quarter = (k: number) => BASE + 360 * MINUTE + k * 15 * MINUTE;
const items = (result: Suggestion) => typeof result === 'string' ? undefined : result.items;

// CAL-06: a seated passenger may listen or read, a walker may only listen to light material, nothing else runs in parallel.
const admits = (fit: ParallelFit | undefined, effort: ChangeItem['effort']) => !!fit &&
  (fit.host === 'seated' ? fit.activity !== 'other' : fit.host === 'walking' && fit.activity === 'listening' && effort === 'light');

const OPEN: HardPreferences = {
  ...DEFAULT_HARD_PREFERENCES, deepWorkWindows: [{start: '06:00', end: '23:00'}], lightWindows: [],
  quietHours: {start: '23:00', end: '06:00'}, slotMinMinutes: 15, slotMaxMinutes: 180, dailyCapMinutes: 600,
};
// The default windows and quiet hours, or one long open day, with varied limits.
const prefsArb: fc.Arbitrary<HardPreferences> = fc.record({
  open: fc.boolean(), buffer: fc.constantFrom(0, 15), slotMin: fc.constantFrom(15, 25), slotMax: fc.constantFrom(45, 90),
  cap: fc.constantFrom(90, 240),
}).map(v => ({
  ...DEFAULT_HARD_PREFERENCES, bufferMinutes: v.buffer, slotMinMinutes: v.slotMin, slotMaxMinutes: v.slotMax, dailyCapMinutes: v.cap,
  ...v.open ? {deepWorkWindows: OPEN.deepWorkWindows, lightWindows: [], quietHours: OPEN.quietHours} : {},
}));
const effortArb = fc.constantFrom('deep' as const, 'light' as const);
const progressArb = fc.constantFrom<LocalTask['progress']>('unknown', 'not-started', 'partial', 'done');
const fitArb: fc.Arbitrary<ParallelFit> = fc.record({
  host: fc.constantFrom('seated' as const, 'walking' as const, 'other' as const),
  activity: fc.constantFrom('listening' as const, 'reading' as const, 'other' as const),
});
const admittedArb = fc.constantFrom<ParallelFit>({host: 'seated', activity: 'reading'}, {host: 'seated', activity: 'listening'},
  {host: 'walking', activity: 'listening'});
// Present in about a third of the cases.
const sometimes = <T>(arb: fc.Arbitrary<T>) => fc.oneof({weight: 2, arbitrary: fc.constant(undefined)}, {weight: 1, arbitrary: arb});
const rare = (arb: fc.Arbitrary<boolean>) => fc.oneof({weight: 3, arbitrary: fc.constant(false)}, {weight: 1, arbitrary: arb});

function event(id: string, start: number, minutes: number, patch: Partial<LocalEvent> = {}): LocalEvent {
  return {
    id, title: id, start: iso(start), end: iso(start + minutes * MINUTE), source: 'user', calendarId: 'local',
    timeZone: DEFAULT_HARD_PREFERENCES.timeZone, version: 1, locked: false, deleted: false, parallel: false, updatedAt: iso(BASE),
    ...patch,
  };
}
const task = (id: string, patch: Partial<LocalTask> = {}): LocalTask =>
  ({id, title: '任务' + id, version: 2, progress: 'unknown', pending: true, ...patch});
const situation = (events: LocalEvent[], tasks: LocalTask[], now: number, prefs: HardPreferences,
  constraints = new Map<string, AdjustmentConstraint>()): Situation => ({events, tasks, now, prefs, constraints});

// Up to four events on today's 15-minute grid from 06:00, some linked to tasks, locked, parallel or deleted.
const eventsArb = fc.array(fc.record({
  at: fc.integer({min: 0, max: 64}), steps: fc.integer({min: 1, max: 8}), linked: fc.boolean(), locked: rare(fc.constant(true)),
  parallel: fc.boolean(), deleted: rare(fc.boolean()), progress: progressArb,
}), {maxLength: 4}).map(specs => {
  const events = specs.map((s, i) => event('e' + i, quarter(s.at), s.steps * 15,
    {locked: s.locked, parallel: s.parallel, deleted: s.deleted, ...s.linked ? {taskId: 't' + i} : {}}));
  const tasks = specs.flatMap((s, i) => s.linked ? [task('t' + i, {progress: s.progress, pending: false})] : []);
  return {events, tasks};
});

const overlaps = (a: {start: string; end: string}, b: {start: string; end: string}, buffer = 0) =>
  ms(a.start) < ms(b.end) + buffer && ms(a.end) > ms(b.start) - buffer;
const inDay = (e: {start: string; end: string}, day: number) =>
  Math.max(0, Math.min(ms(e.end), day + DAY) - Math.max(ms(e.start), day)) / MINUTE;
const minuteOfDay = (t: number) => (t - dayOf(t)) / MINUTE;
const inWindow = (m: number, w: {start: string; end: string}) => {
  const [a, b] = [w.start, w.end].map(c => Number(c.slice(0, 2)) * 60 + Number(c.slice(3)));
  return a < b ? m >= a && m < b : m >= a || m < b;
};
// Every minute of the slot is inside an allowed window and outside quiet hours. Light work may also use light windows.
function windowsAllow(start: number, end: number, effort: ChangeItem['effort'], p: HardPreferences) {
  const windows = effort === 'deep' ? p.deepWorkWindows : [...p.deepWorkWindows, ...p.lightWindows];
  for (let t = start; t < end; t += MINUTE) {
    const m = minuteOfDay(t);
    if (!windows.some(w => inWindow(m, w)) || inWindow(m, p.quietHours)) return false;
  }
  return true;
}

/** CAL-03, CAL-06 and DAY-02 as written: when a single item may be written next to the other events. */
function expectedFit(item: ChangeItem, others: LocalEvent[], now: number, prefs: HardPreferences,
  {goal, task}: {goal?: AdjustmentConstraint; task?: Pick<LocalTask, 'progress' | 'actualMinutes'>}) {
  const start = ms(item.start), end = ms(item.end);
  if (task?.progress === 'done') return false;
  if (goal && (item.effort !== goal.effort || end > ms(goal.deadline))) return false;
  if (item.id && !item.extend && (!item.fromStart || !item.fromEnd || ms(item.fromStart) <= now)) return false;
  if (item.parallelWith !== undefined) {
    const host = others.find(e => e.id === item.parallelWith);
    if (!host || !host.parallel || host.deleted || host.id === item.id || (item.taskId && host.taskId === item.taskId) ||
      !admits(item.fit, item.effort)) return false;
  }
  return within(prefs) && (!goal || within(goal.preferences));
  function within(p: HardPreferences) {
    const minutes = (end - start) / MINUTE;
    if (end <= start || end <= now) return false;
    // Only an extension keeps a start in the past, and it must add time.
    if (item.extend ? !item.id || start !== ms(item.fromStart!) || end <= ms(item.fromEnd!) : start < now) return false;
    if (minutes < p.slotMinMinutes || minutes > p.slotMaxMinutes) return false;
    const day = dayOf(start);
    if (end > day + DAY || !windowsAllow(start, end, item.effort, p)) return false;
    const active = others.filter(e => !e.deleted && e.id !== item.id);
    const host = item.parallelWith === undefined ? undefined : active.find(e => e.id === item.parallelWith);
    if (item.parallelWith !== undefined && (!host || start < ms(host.start) || end > ms(host.end))) return false;
    if (active.some(e => e !== host && overlaps(e, item, p.bufferMinutes * MINUTE))) return false;
    // Task-linked work counts towards the cap, a linked host included. Moving an unlinked event adds nothing.
    const linked = active.filter(e => e.taskId).reduce((sum, e) => sum + inDay(e, day), 0);
    return linked + (item.id && !item.taskId ? 0 : minutes) <= p.dailyCapMinutes;
  }
}

describe('parallel matrix', () => {
  test('CAL-06: only the documented pairs fit, and light work is never stricter than deep work', () => {
    fc.assert(fc.property(fitArb, effortArb, (fit, effort) => {
      expect(compatibleParallel(fit, effort)).toBe(admits(fit, effort));
      if (compatibleParallel(fit, 'deep')) expect(compatibleParallel(fit, 'light')).toBe(true);
    }), pbtParams({seedOffset: 801, numRuns: 100}));
  });
});

describe('write-time check', () => {
  const shapes = ['new', 'move', 'extend', 'parallel'] as const;
  const caseArb = fc.record({
    prefs: prefsArb, calendar: eventsArb, now: fc.integer({min: 0, max: 64}).map(quarter), shape: fc.constantFrom(...shapes),
    // 06:00 to 23:00 on five-minute steps, 10 to 120 minutes long.
    at: fc.integer({min: 0, max: 204}).map(k => BASE + 360 * MINUTE + k * 5 * MINUTE), minutes: fc.integer({min: 2, max: 24}).map(k => k * 5),
    effort: effortArb, linked: fc.boolean(), from: fc.integer({min: -12, max: 12}), cut: fc.integer({min: 1, max: 6}), pick: fc.nat(),
    fit: fc.oneof({weight: 2, arbitrary: admittedArb}, fitArb, fc.constant(undefined)),
    task: sometimes(fc.record({progress: progressArb, actualMinutes: fc.option(fc.constantFrom(0, 30), {nil: undefined})})),
    goal: sometimes(fc.record({deadline: fc.integer({min: 0, max: 72}).map(quarter), effort: effortArb, prefs: prefsArb})),
  }).map(v => {
    const others = [...v.calendar.events];
    const hosts = others.filter(e => e.parallel && !e.deleted);
    const host = v.shape !== 'parallel' ? undefined : (hosts.length ? hosts : others)[v.pick % Math.max(1, (hosts.length ? hosts : others).length)];
    // A parallel item mostly starts inside its host, no earlier than now, and ends with it at the latest.
    const start = host ? Math.max(ms(host.start), v.now) + (Math.abs(v.from) % 4) * 5 * MINUTE : v.at;
    const room = host ? (ms(host.end) - start) / MINUTE : Infinity;
    const end = start + (room >= 10 ? Math.min(v.minutes, room) : v.minutes) * MINUTE;
    const taskId = v.linked ? 'task-x' : undefined;
    let item: ChangeItem;
    if (v.shape === 'new') item = {title: '新安排', start: iso(start), end: iso(end), effort: v.effort, taskId};
    else if (v.shape === 'parallel') {
      item = {title: '途中活动', start: iso(start), end: iso(end), effort: v.effort, taskId, parallelWith: host?.id ?? 'missing',
        ...v.fit ? {fit: v.fit} : {}};
    } else {
      // The event being moved or extended is on the calendar at its original time.
      const fromStart = v.shape === 'extend' ? start : start + v.from * 15 * MINUTE;
      const fromEnd = v.shape === 'extend' ? end - Math.min(v.cut, v.minutes / 5 - 1) * 5 * MINUTE : fromStart + v.minutes * MINUTE;
      others.push(event('moved', fromStart, (fromEnd - fromStart) / MINUTE, taskId ? {taskId} : {}));
      item = {id: 'moved', version: 1, taskId, title: 'moved', fromStart: iso(fromStart), fromEnd: iso(fromEnd),
        start: iso(start), end: iso(end), effort: v.effort, ...v.shape === 'extend' ? {extend: true} : {}};
    }
    const goal = v.goal && {deadline: iso(v.goal.deadline), effort: v.goal.effort, preferences: v.goal.prefs};
    return {shape: v.shape, item, others, now: v.now, prefs: v.prefs, context: {goal, task: v.task}};
  });

  test('CAL-03/CAL-06/DAY-02: an item is accepted exactly when the documented rules allow it', () => {
    const accepted = new Map<string, number>();
    fc.assert(fc.property(caseArb, ({shape, item, others, now, prefs, context}) => {
      const result = fitsAdjustment(item, others, now, prefs, context);
      expect(result).toBe(expectedFit(item, others, now, prefs, context));
      if (result) accepted.set(shape, (accepted.get(shape) ?? 0) + 1);
    }), pbtParams({seedOffset: 802, numRuns: 1000}));
    // Each shape must reach acceptance, or the equivalence above says little. A smaller PBT_RUNS may not.
    if (process.env.PBT_RUNS === undefined) for (const shape of shapes) expect(accepted.get(shape) ?? 0, shape).toBeGreaterThan(0);
  });
});

describe('extending or moving the current event', () => {
  // A chain of linked events from 09:00, each followed by a short or long gap.
  const chainArb = fc.record({
    buffer: fc.constantFrom(0, 15), first: fc.integer({min: 0, max: 8}),
    links: fc.array(fc.record({steps: fc.integer({min: 2, max: 6}), gap: fc.constantFrom(0, 5, 10, 15, 30), locked: rare(fc.constant(true)),
      progress: fc.constantFrom<LocalTask['progress']>('unknown', 'unknown', 'partial', 'done')}), {minLength: 1, maxLength: 5}),
    now: fc.integer({min: -12, max: 60}), shape: fc.constantFrom('minutes', 'minutes', 'until', 'direct', 'both', 'neither'),
    named: fc.option(fc.nat(), {nil: undefined}), bound: fc.option(fc.nat(), {nil: undefined}),
    minutes: fc.integer({min: 1, max: 18}).map(k => k * 5), until: fc.integer({min: 96, max: 264}).map(k => k * 5),
    day: fc.option(fc.integer({min: 0, max: 2}), {nil: undefined}), time: fc.integer({min: 72, max: 252}).map(k => k * 5),
  }).map(v => {
    const events: LocalEvent[] = [];
    let at = BASE + 9 * 60 * MINUTE + v.first * 15 * MINUTE;
    v.links.forEach((link, i) => {
      events.push(event('e' + i, at, link.steps * 15, {taskId: 't' + i, locked: link.locked}));
      at += link.steps * 15 * MINUTE + link.gap * MINUTE;
    });
    const tasks = v.links.map((link, i) => task('t' + i, {progress: link.progress, pending: false}));
    const ctx = situation(events, tasks, BASE + 9 * 60 * MINUTE + v.now * 5 * MINUTE, {...OPEN, bufferMinutes: v.buffer});
    const pick = (n: number | undefined) => n === undefined ? undefined : events[n % events.length].id;
    const request = {event: pick(v.named),
      ...v.shape === 'minutes' || v.shape === 'both' ? {minutes: v.minutes} : {},
      ...v.shape === 'until' || v.shape === 'both' ? {until: clock(v.until)} : {},
      ...v.shape === 'direct' ? {time: clock(v.time), day: v.day} : {}};
    return {ctx, request, bound: pick(v.bound), shape: v.shape};
  });

  test('DAY-02/CAL-02: the documented event is extended or moved, followers keep length and buffer, nothing locked moves', () => {
    fc.assert(fc.property(chainArb, ({ctx, request, bound, shape}) => {
      const result = shiftDay(ctx, request, bound);
      const offered = items(result);
      if (shape === 'both' || shape === 'neither') { expect(offered).toBeUndefined(); return; }
      const byId = (id?: string) => ctx.events.find(e => e.id === id);
      const newEnd = (e: LocalEvent) => request.until !== undefined ? ms(TODAY + 'T' + request.until + ':00+08:00') :
        ms(e.end) + (request.minutes ?? 0) * MINUTE;
      // Named, else the event the last question asked about, else the single unfinished event running now.
      const running = ctx.events.filter(e => ms(e.start) <= ctx.now && newEnd(e) > ctx.now &&
        ctx.tasks.find(t => t.id === e.taskId)?.progress !== 'done');
      const target = shape === 'direct' ? byId(request.event) :
        byId(request.event ?? bound) ?? (request.event === undefined && bound === undefined && running.length === 1 ? running[0] : undefined);
      if (!target || target.locked || (shape === 'direct' && ms(target.start) <= ctx.now)) { expect(offered).toBeUndefined(); return; }
      if (!offered) {
        // The last event, extended by at most an hour inside the open day with no other event within the buffer, must be offered.
        const last = ctx.events.at(-1) === target, end = newEnd(target);
        const clear = ctx.events.every(e => e === target ||
          !overlaps(e, {start: target.start, end: iso(end)}, ctx.prefs.bufferMinutes * MINUTE));
        if (shape !== 'direct' && last && clear && end > Math.max(ms(target.end), ctx.now) && end - ms(target.end) <= 60 * MINUTE &&
          end <= BASE + 23 * 60 * MINUTE && end - ms(target.start) <= OPEN.slotMaxMinutes * MINUTE &&
          ctx.tasks.find(t => t.id === target.taskId)?.progress !== 'done') {
          throw new Error('a free extension was refused: ' + String(result));
        }
        return;
      }
      expect(offered[0].id).toBe(target.id);
      expect(new Set(offered.map(i => i.id)).size).toBe(offered.length);
      const length = (e: {start: string; end: string}) => ms(e.end) - ms(e.start);
      for (const item of offered) {
        const original = byId(item.id)!;
        expect(original.locked).toBe(false);
        expect([item.fromStart, item.fromEnd, item.title, item.taskId]).toEqual([original.start, original.end, original.title, original.taskId]);
      }
      if (shape === 'direct') {
        const day = request.day === undefined ? TODAY : addDays(TODAY, request.day);
        expect(offered).toHaveLength(1);
        expect(ms(offered[0].start)).toBe(ms(day + 'T' + request.time + ':00+08:00'));
        expect(length(offered[0])).toBe(length(target));
        expect(offered[0].extend).toBeUndefined();
        return;
      }
      const [first, ...followers] = offered;
      expect(first).toMatchObject({extend: true, start: target.start});
      expect(ms(first.end)).toBe(newEnd(target));
      expect(ms(first.end)).toBeGreaterThan(Math.max(ms(target.end), ctx.now));
      // Followers are the next events in order. Each keeps its length, never starts earlier, and leaves the buffer.
      const later = ctx.events.slice(ctx.events.indexOf(target) + 1);
      expect(followers.map(i => i.id)).toEqual(later.slice(0, followers.length).map(e => e.id));
      const buffer = ctx.prefs.bufferMinutes * MINUTE;
      offered.slice(1).forEach((item, i) => {
        const original = byId(item.id)!;
        expect(length(item)).toBe(length(original));
        expect(ms(item.start)).toBeGreaterThanOrEqual(ms(original.start));
        expect(ms(item.start)).toBeGreaterThanOrEqual(ms(offered[i].end) + buffer);
      });
      const untouched = later[followers.length];
      if (untouched) expect(ms(untouched.start)).toBeGreaterThanOrEqual(ms(offered.at(-1)!.end) + buffer);
    }), pbtParams({seedOffset: 804, numRuns: 1000}));
  });
});

describe('an activity during a trip', () => {
  const tripArb = fc.record({
    prefs: prefsArb, enabled: fc.oneof({weight: 4, arbitrary: fc.constant(true)}, {weight: 1, arbitrary: fc.constant(false)}),
    trip: fc.integer({min: 8, max: 48}), steps: fc.integer({min: 4, max: 12}), linkedTrip: fc.boolean(), other: fc.option(fc.integer({min: 0, max: 64}), {nil: undefined}),
    now: fc.integer({min: 0, max: 64}), host: fc.constantFrom('trip', 'trip', 'other'), ask: fc.constantFrom('study', 'study', 'trip-task', 'activity', 'none'),
    progress: progressArb, remaining: fc.option(fc.constantFrom(20, 30, 60), {nil: undefined}), effort: fc.option(effortArb, {nil: undefined}),
    fit: fitArb, minutes: fc.option(fc.constantFrom(15, 30, 45, 120), {nil: undefined}),
  }).map(v => {
    const trip = event('trip', quarter(v.trip), v.steps * 15, {locked: true, parallel: v.enabled, ...v.linkedTrip ? {taskId: 'trip-task'} : {}});
    const events = [trip, ...v.other === undefined ? [] : [event('other', quarter(v.other), 30)]];
    const tasks = [task('study', {progress: v.progress, remainingMinutes: v.remaining}), task('trip-task', {pending: false})];
    const constraints = new Map<string, AdjustmentConstraint>(v.effort ?
      [['study', {deadline: iso(BASE + 3 * DAY), effort: v.effort, preferences: v.prefs}]] : []);
    const ctx = situation(events, tasks, quarter(v.now), v.prefs, constraints);
    const request = {host: v.host, fit: v.fit, minutes: v.minutes,
      ...v.ask === 'study' || v.ask === 'trip-task' ? {task: v.ask} : {}, ...v.ask === 'activity' ? {activity: '听播客'} : {}};
    return {ctx, request};
  });

  test('CAL-06: an offered activity sits inside a live parallel host, in an admitted pair, for the requested task and length', () => {
    fc.assert(fc.property(tripArb, ({ctx, request}) => {
      const offered = items(parallel(ctx, request));
      const host = ctx.events.find(e => e.id === request.host)!;
      const requested = ctx.tasks.find(t => t.id === request.task);
      const effort = (requested && ctx.constraints.get(requested.id)?.effort) ?? 'light';
      if (!admits(request.fit, effort)) { expect(offered).toBeUndefined(); return; }
      if (!offered) return;
      expect(offered).toHaveLength(1);
      const [item] = offered;
      expect(host.parallel && !host.deleted && ms(host.end) > ctx.now).toBe(true);
      expect(item).toMatchObject({parallelWith: host.id, fit: request.fit, effort, taskId: request.task,
        title: requested?.title ?? request.activity});
      if (requested) expect(requested.pending && requested.progress !== 'done' && requested.id !== host.taskId).toBe(true);
      expect(ms(item.end) - ms(item.start)).toBe((request.minutes ?? requested?.remainingMinutes ?? NaN) * MINUTE);
      expect(ms(item.start) >= Math.max(ctx.now, ms(host.start)) && ms(item.end) <= ms(host.end)).toBe(true);
      const buffer = ctx.prefs.bufferMinutes * MINUTE;
      expect(ctx.events.some(e => e !== host && overlaps(e, item, buffer))).toBe(false);
    }), pbtParams({seedOffset: 805, numRuns: 1000}));
  });

  test('CAL-06: a free future trip always takes an admitted light activity', () => {
    fc.assert(fc.property(admittedArb, fc.integer({min: 1, max: 6}).map(k => k * 15), (fit, minutes) => {
      const ctx = situation([event('trip', quarter(32), 180, {locked: true, parallel: true})], [], quarter(4), OPEN);
      expect(items(parallel(ctx, {host: 'trip', activity: '听播客', fit, minutes}))).toHaveLength(1);
    }), pbtParams({seedOffset: 806, numRuns: 60}));
  });
});

describe('helping with an overlap', () => {
  test('CAL-07: only unlocked, unstarted, unfinished events that overlap the source move, keeping their length, clear of all others', () => {
    fc.assert(fc.property(eventsArb, prefsArb, fc.integer({min: 0, max: 64}), fc.nat(), fc.boolean(),
      ({events, tasks}, prefs, now, pick, missing) => {
        const ctx = situation(events, tasks, quarter(now), prefs);
        const source = missing || !events.length ? undefined : events[pick % events.length];
        const result = handleOverlap(ctx, source?.id ?? 'missing');
        const offered = items(result);
        const live = events.filter(e => !e.deleted);
        const crossing = source && live.filter(e => e !== source && overlaps(e, source));
        if (!source || source.deleted || !crossing?.length) { expect(offered).toBeUndefined(); return; }
        if (!offered) return;
        const done = (e: LocalEvent) => tasks.some(t => t.id === e.taskId && t.progress === 'done');
        const movable = (e: LocalEvent) => !e.locked && ms(e.start) > ctx.now && !done(e);
        expect(new Set(offered.map(i => i.id)).size).toBe(offered.length);
        for (const item of offered) {
          const original = live.find(e => e.id === item.id)!;
          // The source itself moves only when nothing overlapping it can.
          expect(crossing.includes(original) || (original === source && !crossing.some(movable))).toBe(true);
          expect(movable(original)).toBe(true);
          expect(ms(item.end) - ms(item.start)).toBe(ms(original.end) - ms(original.start));
          expect([item.fromStart, item.fromEnd]).toEqual([original.start, original.end]);
          expect(ms(item.start)).toBeGreaterThanOrEqual(ctx.now);
        }
        const after = live.map(e => offered.find(i => i.id === e.id) ?? e);
        const buffer = prefs.bufferMinutes * MINUTE;
        for (const item of offered) {
          expect(after.some(e => e.id !== item.id && overlaps(e, item, buffer)), item.id + ' still overlaps').toBe(false);
        }
      }), pbtParams({seedOffset: 807, numRuns: 1000}));
  });
});

describe('continuing remaining work', () => {
  const continueArb = fc.record({
    prefs: prefsArb, now: fc.integer({min: 0, max: 64}), tomorrow: fc.boolean(), busy: fc.array(fc.integer({min: 0, max: 64}), {maxLength: 3}),
    tasks: fc.array(fc.record({
      progress: progressArb, remaining: fc.option(fc.constantFrom(0, 15, 30, 45, 60, 100, 150), {nil: undefined}),
      work: fc.option(fc.constant('收尾'), {nil: undefined}), slot: fc.constantFrom('none', 'none', 'past', 'future'),
    }), {minLength: 1, maxLength: 3}),
  }).map(v => {
    const day = v.tomorrow ? addDays(TODAY, 1) : TODAY;
    const offset = v.tomorrow ? DAY : 0;
    const tasks = v.tasks.map((t, i) => task('t' + i, {progress: t.progress, remainingWork: t.work,
      remainingMinutes: t.progress === 'done' ? 0 : t.remaining}));
    const events = [
      ...v.busy.map((k, i) => event('busy' + i, quarter(k) + offset, 60)),
      ...v.tasks.flatMap((t, i) => t.slot === 'none' ? [] :
        [event('slot' + i, t.slot === 'past' ? BASE + 6 * 60 * MINUTE : BASE + DAY + 22 * 60 * MINUTE, 30, {taskId: 't' + i})]),
    ];
    return {ctx: situation(events, tasks, quarter(v.now), v.prefs), day};
  });

  test('PLAN-01: remaining work goes to the given day in even slots that add up, never before now or into other events', () => {
    fc.assert(fc.property(continueArb, ({ctx, day}) => {
      const result = continueTomorrow(ctx, ctx.tasks, day);
      // Only unfinished work with time left and no slot still ahead is scheduled.
      const eligible = ctx.tasks.filter(t => t.progress !== 'done' && (t.remainingMinutes ?? 0) > 0 &&
        !ctx.events.some(e => e.taskId === t.id && ms(e.start) > ctx.now));
      if (!eligible.length) { expect(result).toBe('暂无需要新排的时段。'); return; }
      const offered = items(result);
      if (!offered) return;
      const start = ms(day + 'T00:00:00+08:00');
      const p = ctx.prefs;
      for (const t of eligible) {
        const slots = offered.filter(i => i.taskId === t.id);
        const lengths = slots.map(i => (ms(i.end) - ms(i.start)) / MINUTE);
        expect(lengths.reduce((a, b) => a + b, 0)).toBe(t.remainingMinutes);
        expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThanOrEqual(1);
        for (const item of slots) {
          expect(item).toMatchObject({taskVersion: t.version, title: t.remainingWork ? t.title + ' · ' + t.remainingWork : t.title});
        }
      }
      expect(offered.every(i => eligible.some(t => t.id === i.taskId))).toBe(true);
      const buffer = p.bufferMinutes * MINUTE;
      for (const item of offered) {
        const minutes = (ms(item.end) - ms(item.start)) / MINUTE;
        expect(ms(item.start) >= Math.max(start, ctx.now) && ms(item.end) <= start + DAY).toBe(true);
        expect(minutes >= p.slotMinMinutes && minutes <= p.slotMaxMinutes).toBe(true);
        expect(windowsAllow(ms(item.start), ms(item.end), item.effort, p)).toBe(true);
        expect([...ctx.events.filter(e => !e.deleted), ...offered].some(e => e !== item && overlaps(e, item, buffer))).toBe(false);
      }
      const linked = [...ctx.events.filter(e => e.taskId && !e.deleted), ...offered].reduce((sum, e) => sum + inDay(e, start), 0);
      expect(linked).toBeLessThanOrEqual(p.dailyCapMinutes);
    }), pbtParams({seedOffset: 808, numRuns: 1000}));
  });

  test('PLAN-01: a free open day always takes remaining work within the daily cap', () => {
    fc.assert(fc.property(fc.integer({min: 1, max: 32}).map(k => k * 15), fc.boolean(), (remaining, partial) => {
      const work = task('t0', {progress: partial ? 'partial' : 'unknown', remainingMinutes: remaining});
      const ctx = situation([], [work], quarter(4), {...OPEN, slotMaxMinutes: 90, dailyCapMinutes: 480});
      expect(items(continueTomorrow(ctx, [work], addDays(TODAY, 1)))?.length).toBe(Math.ceil(remaining / 90));
    }), pbtParams({seedOffset: 809, numRuns: 100}));
  });
});
