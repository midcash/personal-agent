import {describe, expect, test} from 'vitest';
import fc from 'fast-check';
import {
  availability, planWindow, resolveDeadline, revisedDeadline, schedule, stillFits,
  type CalendarSnapshot, type Goal, type Plan, type Slot,
} from '../src/core/planning.ts';
import {DEFAULT_HARD_PREFERENCES, HardPreferencesSchema, type CalendarEvent, type HardPreferences} from '../src/core/schemas.ts';
import {pbtParams} from './pbt-config.ts';

// Independent fixed UTC+8 arithmetic, so the oracle does not reuse the code under test.
const MINUTE = 60_000;
const DAY = 86_400_000;
const ZONE = 8 * 3_600_000;
const pad = (n: number) => String(n).padStart(2, '0');
const iso = (ms: number) => new Date(ms + ZONE).toISOString().replace('Z', '+08:00');
const localDate = (ms: number) => new Date(ms + ZONE).toISOString().slice(0, 10);
const midnightOf = (date: string) => Date.parse(date + 'T00:00:00Z') - ZONE;
const shiftDate = (date: string, days: number) => localDate(midnightOf(date) + days * DAY);
const clock = (m: number) => pad(Math.floor(m / 60)) + ':' + pad(m % 60);
const clockMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const minuteOfDay = (ms: number) => Math.floor((ms + ZONE) % DAY / MINUTE);
// A window covers minute m when m lies in [start, end), wrapping past midnight.
const covers = (w: {start: string; end: string}, m: number) =>
  (m - clockMinutes(w.start) + 1440) % 1440 < (clockMinutes(w.end) - clockMinutes(w.start) + 1440) % 1440;
const overlap = (a: number, b: number, x: number, y: number) => Math.max(0, Math.min(b, y) - Math.max(a, x));

const FROM = Date.parse('2026-01-01T00:00:00+08:00');
const TO = Date.parse('2028-12-31T00:00:00+08:00');
const nowArb = fc.integer({min: FROM, max: TO});
const gridClock = fc.integer({min: 0, max: 47}).map(i => clock(i * 30));
const windowArb = fc.tuple(gridClock, gridClock).filter(([a, b]) => a !== b).map(([start, end]) => ({start, end}));
const quietArb = fc.oneof(
  {weight: 3, arbitrary: fc.tuple(fc.integer({min: 40, max: 47}), fc.integer({min: 10, max: 18}))
    .map(([a, b]) => ({start: clock(a * 30), end: clock(b * 30)}))},
  {weight: 1, arbitrary: windowArb},
);
const prefsArb: fc.Arbitrary<HardPreferences> = fc.record({
  deepWorkWindows: fc.array(windowArb, {minLength: 1, maxLength: 3}),
  lightWindows: fc.array(windowArb, {maxLength: 2}),
  quietHours: quietArb,
  dailyCapMinutes: fc.integer({min: 30, max: 480}),
  slotMinMinutes: fc.integer({min: 15, max: 90}),
  span: fc.integer({min: 0, max: 105}),
  bufferMinutes: fc.oneof(fc.constant(0), fc.integer({min: 0, max: 60})),
}).map(({span, ...p}) => HardPreferencesSchema.parse({
  ...p, timeZone: DEFAULT_HARD_PREFERENCES.timeZone, slotMaxMinutes: Math.max(20, Math.min(120, p.slotMinMinutes + span)),
}));
const taskArb = (p: HardPreferences) => fc.record({
  title: fc.constantFrom('读文档', '联调', '写脚本', '模拟面试'),
  output: fc.constant('产出'),
  minutes: fc.oneof(
    {weight: 4, arbitrary: fc.integer({min: p.slotMinMinutes, max: p.slotMaxMinutes})},
    {weight: 1, arbitrary: fc.integer({min: 1, max: 120})},
  ),
  effort: fc.constantFrom('deep' as const, 'light' as const),
});
// Existing events on a 5-minute grid from two days before now to `days` days after.
const intervalArb = (now: number, days: number) =>
  fc.tuple(fc.integer({min: -576, max: 288 * days}), fc.integer({min: 1, max: 48})).map(([k, d]) => {
    const a = Math.floor(now / (5 * MINUTE)) * 5 * MINUTE + k * 5 * MINUTE;
    return {start: iso(a), end: iso(a + d * 5 * MINUTE)};
  });
const studyArb = (now: number, days: number) => fc.array(intervalArb(now, days), {maxLength: 4})
  .map(list => list.map((e, i): CalendarEvent => ({...e, id: 'study-' + i, calendarId: 'local', title: '已排', timeZone: 'Etc/GMT-8'})));

type Scenario = {now: number; prefs: HardPreferences; deadline: string; tasks: Goal['tasks']; busy: CalendarSnapshot['busy']; study: CalendarEvent[]};
const scenarioArb = (opts: {maxTasks?: number; eventDays?: number} = {}): fc.Arbitrary<Scenario> =>
  fc.record({now: nowArb, prefs: prefsArb, horizon: fc.integer({min: 30, max: 16 * 24 * 60})}).chain(({now, prefs, horizon}) => fc.record({
    now: fc.constant(now),
    prefs: fc.constant(prefs),
    deadline: fc.constant(iso(Math.ceil((now + horizon * MINUTE) / MINUTE) * MINUTE)),
    tasks: fc.array(taskArb(prefs), {minLength: 1, maxLength: opts.maxTasks ?? 4}),
    busy: fc.array(intervalArb(now, opts.eventDays ?? 6), {maxLength: 6}),
    study: studyArb(now, opts.eventDays ?? 6),
  }));

const goalOf = (tasks: Goal['tasks']): Goal => ({kind: 'plan', goal: '完成演示', day: '明天', time: '18:00', constraints: {}, soft: [], tasks});
const keys = () => {
  let n = 0;
  return () => 'k' + n++;
};
const planOf = (s: Scenario, slots: Slot[]): Plan => ({
  id: 'p', version: 1, goal: goalOf(s.tasks), deadline: s.deadline, preferences: s.prefs, base: s.prefs, slots, status: 'offered',
});
const run = (s: Scenario, snapshot: CalendarSnapshot = s) => schedule(goalOf(s.tasks), s.now, s.deadline, s.prefs, snapshot, keys());

/** Minutes of task-linked work already on the local day that contains `at`. */
function plannedOn(study: readonly CalendarEvent[], at: number) {
  const day = midnightOf(localDate(at));
  return study.reduce((sum, e) => sum + overlap(Date.parse(e.start), Date.parse(e.end), day, day + DAY) / MINUTE, 0);
}

/** Hard constraints for one slot, ignoring other new slots: PREF-01 windows, quiet hours, buffers and limits. */
function slotProblems(s: Scenario, task: Goal['tasks'][number], a: number): string[] {
  const {prefs} = s;
  const b = a + task.minutes * MINUTE;
  const buffer = prefs.bufferMinutes * MINUTE;
  const problems: string[] = [];
  if (a < s.now) problems.push('starts in the past');
  if (b > Date.parse(s.deadline)) problems.push('ends after the deadline');
  if (task.minutes < prefs.slotMinMinutes || task.minutes > prefs.slotMaxMinutes) problems.push('slot length outside limits');
  if (b > midnightOf(localDate(a)) + DAY) problems.push('crosses midnight');
  else {
    const windows = task.effort === 'deep' ? prefs.deepWorkWindows : [...prefs.deepWorkWindows, ...prefs.lightWindows];
    // Every minute the slot touches must be allowed, including a partial first or last minute.
    const first = minuteOfDay(a), last = minuteOfDay(b - 1);
    for (let m = first; m <= last; m++) {
      if (!windows.some(w => covers(w, m)) || covers(prefs.quietHours, m)) {
        problems.push('outside allowed windows at ' + clock(m));
        break;
      }
    }
  }
  for (const e of [...s.busy, ...s.study]) {
    if (Date.parse(e.start) < b + buffer && Date.parse(e.end) > a - buffer) problems.push('within buffer of ' + e.start);
  }
  if (plannedOn(s.study, a) + task.minutes > prefs.dailyCapMinutes) problems.push('daily cap');
  return problems;
}

describe('deterministic scheduling properties', () => {
  test('GOAL-01/PREF-01: every proposed slot keeps task order, windows, quiet hours, buffers, deadline and daily cap', () => {
    fc.assert(fc.property(scenarioArb(), s => {
      const slots = run(s);
      if (!slots) return;
      const horizon = midnightOf(shiftDate(localDate(s.now), 14));
      const buffer = s.prefs.bufferMinutes * MINUTE;
      expect(slots).toHaveLength(s.tasks.length);
      expect(new Set(slots.map(slot => slot.key)).size).toBe(slots.length);
      const perDay = new Map<number, number>();
      slots.forEach((slot, i) => {
        const task = s.tasks[i];
        const a = Date.parse(slot.start), b = Date.parse(slot.end);
        expect(slot).toMatchObject({...task, status: 'waiting'});
        expect(slot.start.endsWith('+08:00') && slot.end.endsWith('+08:00')).toBe(true);
        expect(b - a).toBe(task.minutes * MINUTE);
        expect(a % MINUTE).toBe(0);
        expect(a).toBeLessThan(horizon);
        expect(slotProblems(s, task, a)).toEqual([]);
        if (i > 0) expect(a).toBeGreaterThanOrEqual(Date.parse(slots[i - 1].end) + buffer);
        const day = midnightOf(localDate(a));
        perDay.set(day, (perDay.get(day) ?? plannedOn(s.study, a)) + task.minutes);
      });
      for (const used of perDay.values()) expect(used).toBeLessThanOrEqual(s.prefs.dailyCapMinutes);
    }), pbtParams({seedOffset: 401, numRuns: 300}));
  });

  test('GOAL-01: a single task gets the earliest feasible 5-minute start, and no slot only when none exists', () => {
    fc.assert(fc.property(scenarioArb({maxTasks: 1}), s => {
      const [task] = s.tasks;
      const limit = Math.min(Date.parse(s.deadline), midnightOf(shiftDate(localDate(s.now), 14)));
      let earliest: number | undefined;
      for (let a = Math.ceil(s.now / (5 * MINUTE)) * 5 * MINUTE; a < limit; a += 5 * MINUTE) {
        if (!slotProblems(s, task, a).length) {
          earliest = a;
          break;
        }
      }
      const slots = run(s);
      expect(slots && Date.parse(slots[0].start)).toBe(earliest);
    }), pbtParams({seedOffset: 402}));
  });

  test('CAL-03: a fresh offer still fits at approval time, until its first slot starts, and after each verified write', () => {
    fc.assert(fc.property(scenarioArb(), fc.double({min: 0, max: 1, noNaN: true}), (s, fraction) => {
      const slots = run(s);
      if (!slots) return;
      const plan = planOf(s, slots);
      expect(stillFits(plan, s.now, s)).toBe(true);
      const later = s.now + Math.floor((Date.parse(slots[0].start) - s.now) * fraction);
      expect(stillFits(plan, later, s)).toBe(true);
      // writeApproved rereads the calendar after each verified slot, which now holds that event.
      for (let k = 1; k <= slots.length; k++) {
        const written = slots.slice(0, k).map((slot, i): CalendarEvent => ({
          id: 'written-' + i, calendarId: 'local', title: slot.title, start: slot.start, end: slot.end, timeZone: 'Etc/GMT-8',
        }));
        const progressed = {...plan, slots: slots.map((slot, i) => i < k ? {...slot, status: 'verified' as const} : slot)};
        expect(stillFits(progressed, s.now, {busy: s.busy, study: [...s.study, ...written]})).toBe(true);
      }
    }), pbtParams({seedOffset: 403}));
  });

  test('CAL-03: an approved plan stops fitting exactly when a new ordinary event comes within a buffer of one of its slots', () => {
    fc.assert(fc.property(scenarioArb(), fc.nat(), fc.integer({min: -180, max: 180}), fc.integer({min: 1, max: 120}),
      (s, pick, shift, length) => {
        const slots = run(s);
        if (!slots) return;
        const anchor = Date.parse(slots[pick % slots.length].start) + shift * MINUTE;
        const extra = {start: iso(anchor), end: iso(anchor + length * MINUTE)};
        const buffer = s.prefs.bufferMinutes * MINUTE;
        const clash = slots.some(slot => anchor < Date.parse(slot.end) + buffer && anchor + length * MINUTE > Date.parse(slot.start) - buffer);
        expect(stillFits(planOf(s, slots), s.now, {busy: [...s.busy, extra], study: s.study})).toBe(!clash);
      }), pbtParams({seedOffset: 404}));
  });

  test('CAL-03/REC-03: a plan with a changed status, length or order no longer fits', () => {
    fc.assert(fc.property(scenarioArb(), fc.nat(), fc.constantFrom('pending', 'rejected', 'minutes', 'swap'), (s, pick, change) => {
      const slots = run(s);
      if (!slots) return;
      const i = pick % slots.length;
      const changed = slots.map(slot => ({...slot}));
      if (change === 'minutes') changed[i].minutes += 1;
      else if (change === 'swap') {
        if (slots.length < 2 || slots[0].start === slots[1].start) return;
        [changed[0], changed[1]] = [changed[1], changed[0]];
      } else changed[i].status = change;
      expect(stillFits(planOf(s, changed), s.now, s)).toBe(false);
    }), pbtParams({seedOffset: 405}));
  });

  test('GOAL-01/CAL-03: a planning window starts one local day before now, ends two local days after the last plannable date, and drops nothing that matters', () => {
    fc.assert(fc.property(scenarioArb({eventDays: 20}), s => {
      const window = planWindow(s.now, s.deadline);
      const today = localDate(s.now);
      const last = localDate(Math.min(Date.parse(s.deadline), midnightOf(shiftDate(today, 14)) - 1));
      expect(window.startIso.endsWith('+08:00') && window.endIso.endsWith('+08:00')).toBe(true);
      expect(Date.parse(window.startIso)).toBe(midnightOf(shiftDate(today, -1)));
      expect(Date.parse(window.endIso)).toBe(midnightOf(shiftDate(last, 2)));
      // The calendar returns events that overlap the window. Planning must not depend on anything else.
      const a = Date.parse(window.startIso), b = Date.parse(window.endIso);
      const inside = <T extends {start: string; end: string}>(list: T[]) =>
        list.filter(e => Date.parse(e.start) < b && Date.parse(e.end) > a);
      const visible = {busy: inside(s.busy), study: inside(s.study)};
      const full = run(s);
      expect(run(s, visible)).toEqual(full);
      if (full) expect(stillFits(planOf(s, full), s.now, visible)).toBe(true);
    }), pbtParams({seedOffset: 406}));
    fc.assert(fc.property(nowArb, fc.integer({min: 0, max: 3 * DAY}), (now, back) => {
      expect(() => planWindow(now, iso(now - back))).toThrow();
    }), pbtParams({seedOffset: 407}));
  });

  test('PREF-01: a fresh availability check accepts a minute-aligned slot exactly when every hard constraint holds', () => {
    fc.assert(fc.property(scenarioArb({maxTasks: 1}), fc.integer({min: -120, max: 16 * 24 * 60}), (s, offset) => {
      const start = Math.floor(s.now / MINUTE) * MINUTE + offset * MINUTE;
      const fits = availability(s.now, s.deadline, s.prefs, s);
      expect(fits(s.tasks[0], start)).toBe(slotProblems(s, s.tasks[0], start).length === 0);
    }), pbtParams({seedOffset: 408, numRuns: 400}));
  });

  test('PREF-01: an availability check never accepts a slot that starts part-way through a minute', () => {
    fc.assert(fc.property(scenarioArb({maxTasks: 1}), fc.integer({min: -120, max: 16 * 24 * 60}),
      fc.integer({min: 1, max: MINUTE - 1}), (s, offset, ms) => {
        const start = Math.floor(s.now / MINUTE) * MINUTE + offset * MINUTE + ms;
        expect(availability(s.now, s.deadline, s.prefs, s)(s.tasks[0], start)).toBe(false);
      }), pbtParams({seedOffset: 420, numRuns: 400}));
  });

  test('PREF-01: availability rejects a quiet-hours slot that starts part-way through a minute', () => {
    const now = Date.parse('2026-12-18T00:00:00+08:00');
    const fits = availability(now, '2026-12-19T00:00:00+08:00', DEFAULT_HARD_PREFERENCES, {busy: [], study: []});
    expect(fits({title: '联调', output: '脚本', minutes: 30, effort: 'deep'}, Date.parse('2026-12-18T03:00:00.500+08:00'))).toBe(false);
  });

  test('PREF-01: repeated availability checks never accept more task minutes on a day than its cap', () => {
    fc.assert(fc.property(scenarioArb(), fc.array(fc.integer({min: 0, max: 3 * 24 * 12}), {minLength: 1, maxLength: 12}), (s, steps) => {
      const fits = availability(s.now, s.deadline, s.prefs, s);
      const used = new Map<number, number>();
      for (const [i, step] of steps.entries()) {
        const task = s.tasks[i % s.tasks.length];
        const start = Math.ceil(s.now / (5 * MINUTE)) * 5 * MINUTE + step * 5 * MINUTE;
        if (!fits(task, start)) continue;
        const day = midnightOf(localDate(start));
        used.set(day, (used.get(day) ?? plannedOn(s.study, start)) + task.minutes);
        expect(used.get(day)).toBeLessThanOrEqual(s.prefs.dailyCapMinutes);
      }
    }), pbtParams({seedOffset: 409}));
  });
});

// Weekday arithmetic from a known Monday, independent of Date#getUTCDay.
const MONDAY = midnightOf('2024-01-01');
const dayIndex = (date: string) => Math.round((midnightOf(date) - MONDAY) / DAY);
const weekday = (date: string) => ((dayIndex(date) % 7) + 7) % 7;
const week = (date: string) => Math.floor(dayIndex(date) / 7);
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

function expectedDate(day: string, reference: string): string | undefined {
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  const relative = ({今天: 0, 明天: 1, 后天: 2} as Record<string, number>)[day];
  if (relative !== undefined) return shiftDate(reference, relative);
  const target = WEEKDAYS.indexOf(day.at(-1) === '天' ? '日' : day.at(-1)!);
  const candidates = Array.from({length: 22}, (_, i) => shiftDate(reference, i - 7)).filter(d => weekday(d) === target);
  if (day.startsWith('下')) return candidates.find(d => week(d) === week(reference) + 1);
  if (day.startsWith('本') || day.startsWith('这')) return candidates.find(d => week(d) === week(reference));
  return candidates.find(d => d >= reference);
}
const dayWordArb = fc.oneof(
  fc.constantFrom('今天', '明天', '后天'),
  fc.tuple(fc.constantFrom('', '本', '这', '下'), fc.constantFrom(...WEEKDAYS, '天')).map(([p, d]) => p + '周' + d),
);
const isoDayArb = (now: number) => fc.integer({min: -3, max: 30}).map(n => localDate(now + n * DAY));
const clockArb = fc.tuple(fc.integer({min: 0, max: 23}), fc.integer({min: 0, max: 59})).map(([h, m]) => pad(h) + ':' + pad(m));
// Near local midnight, where a UTC date would name the wrong day.
const referenceArb = fc.oneof(
  nowArb,
  fc.tuple(fc.integer({min: 0, max: 1000}), fc.integer({min: -90, max: 90}))
    .map(([d, m]) => midnightOf(localDate(FROM + d * DAY)) + m * MINUTE + (m < 0 ? 59_999 : 0)),
);

describe('deadline resolution properties', () => {
  test('GOAL-01: relative days, weekdays and ISO dates resolve on the reference turn\'s local date and only to a future clock', () => {
    const caseArb = referenceArb.chain(reference => fc.tuple(fc.constant(reference), fc.oneof(dayWordArb, isoDayArb(reference))));
    fc.assert(fc.property(caseArb, fc.integer({min: 0, max: 3 * DAY}), clockArb, ([reference, day], lag, time) => {
      const now = reference + lag;
      const goal = {...goalOf([{title: '联调', output: '脚本', minutes: 30, effort: 'deep'}]), day, time};
      const expected = expectedDate(day, localDate(reference)) + 'T' + time + ':00+08:00';
      if (Date.parse(expected) <= now) expect(() => resolveDeadline(goal, now, reference)).toThrow();
      else expect(resolveDeadline(goal, now, reference)).toBe(expected);
      // Without a separate reference, the current turn is the reference.
      const own = expectedDate(day, localDate(now)) + 'T' + time + ':00+08:00';
      if (Date.parse(own) <= now) expect(() => resolveDeadline(goal, now)).toThrow();
      else expect(resolveDeadline(goal, now)).toBe(own);
    }), pbtParams({seedOffset: 410, numRuns: 400}));
  });

  test('GOAL-01: impossible calendar dates never resolve to a deadline', () => {
    const invalid = fc.oneof(
      fc.tuple(fc.integer({min: 2026, max: 2030}), fc.integer({min: 13, max: 99}), fc.integer({min: 1, max: 28})),
      fc.tuple(fc.integer({min: 2026, max: 2030}), fc.constantFrom(4, 6, 9, 11), fc.constant(31)),
      fc.tuple(fc.constantFrom(2026, 2027, 2029, 2030), fc.constant(2), fc.constantFrom(29, 30)),
      fc.tuple(fc.integer({min: 2026, max: 2030}), fc.integer({min: 1, max: 12}), fc.constantFrom(0, 32)),
    ).map(([y, m, d]) => y + '-' + pad(m) + '-' + pad(d));
    fc.assert(fc.property(invalid, clockArb, (day, time) => {
      const goal = {...goalOf([{title: '联调', output: '脚本', minutes: 30, effort: 'deep'}]), day, time};
      expect(() => resolveDeadline(goal, FROM)).toThrow();
    }), pbtParams({seedOffset: 412}));
  });

  test('GOAL-03: a revised clock keeps the prior date, while a repeated day word still resolves at the turn that said it', () => {
    fc.assert(fc.property(referenceArb, fc.integer({min: 0, max: 2 * DAY}), clockArb, clockArb, dayWordArb,
      fc.constantFrom('改到 %s', '日期不变，改到 %s', '截止日保持不变，%s 截止'),
      (said, lag, time, priorTime, day, template) => {
        const now = said + lag;
        const goal = {...goalOf([{title: '联调', output: '脚本', minutes: 30, effort: 'deep'}]), day, time};
        const priorDate = expectedDate(day, localDate(said))!;
        const prior = priorDate + 'T' + priorTime + ':00+08:00';
        const keep = template.includes('不变');
        const turns = [{user: day + ' ' + priorTime + ' 截止', at: said}, {user: template.replace('%s', time), at: now}];
        // The date word stays with its turn unless the latest turn keeps the prior date.
        const priorAlive = Date.parse(prior) > now;
        const date = keep ? priorDate : expectedDate(day, localDate(said))!;
        const expected = date + 'T' + time + ':00+08:00';
        const valid = (!keep || priorAlive) && Date.parse(expected) > now;
        if (valid) expect(revisedDeadline(goal, now, turns, prior)).toBe(expected);
        else expect(() => revisedDeadline(goal, now, turns, prior)).toThrow();
        // Without any turn naming the day, only the prior date can anchor a clock change.
        const clockOnly = [{user: template.replace('%s', time), at: now}];
        const kept = priorDate + 'T' + time + ':00+08:00';
        if (priorAlive && Date.parse(kept) > now) expect(revisedDeadline(goal, now, clockOnly, prior)).toBe(kept);
        else expect(() => revisedDeadline(goal, now, clockOnly, prior)).toThrow();
        expect(() => revisedDeadline(goal, now, clockOnly)).toThrow();
        // A day word whose turn time is unknown cannot be anchored.
        expect(() => revisedDeadline(goal, now, [{user: day + ' ' + time}])).toThrow();
      }), pbtParams({seedOffset: 413, numRuns: 300}));
  });
});
