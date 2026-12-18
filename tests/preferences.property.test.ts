import {describe, expect, test} from 'vitest';
import fc from 'fast-check';
import {PlanConstraints} from '../src/core/planning-preferences.ts';
import {planPreferences, type Goal} from '../src/core/planning.ts';
import {DEFAULT_HARD_PREFERENCES as base, HardPreferencesSchema, TimeWindowSchema} from '../src/core/schemas.ts';
import {pbtParams} from './pbt-config.ts';

const pad = (n: number) => String(n).padStart(2, '0');
const clockArb = fc.tuple(fc.integer({min: 0, max: 23}), fc.integer({min: 0, max: 59})).map(([h, m]) => pad(h) + ':' + pad(m));
const windowArb = fc.record({start: clockArb, end: clockArb}).filter(w => w.start !== w.end);
// Equal clocks are rare among random pairs, so draw them on purpose.
const clockPairArb = fc.oneof(clockArb.map(clock => [clock, clock] as const), fc.tuple(clockArb, clockArb));
// Near-miss clocks: hour or minute out of range, missing padding, or a different separator.
const badClockArb = fc.oneof(
  fc.tuple(fc.integer({min: 24, max: 99}), fc.integer({min: 0, max: 59})).map(([h, m]) => pad(h) + ':' + pad(m)),
  fc.tuple(fc.integer({min: 0, max: 23}), fc.integer({min: 60, max: 99})).map(([h, m]) => pad(h) + ':' + pad(m)),
  fc.tuple(fc.integer({min: 0, max: 9}), fc.integer({min: 0, max: 59})).map(([h, m]) => h + ':' + pad(m)),
  clockArb.map(clock => clock.replace(':', '：')),
);
// Off-by-one and loosened limits only show up at a bound, so draw its neighbours on purpose.
const around = (min: number, max: number) => fc.oneof(
  {arbitrary: fc.constantFrom(min - 1, min, max, max + 1), weight: 2},
  {arbitrary: fc.integer({min: min - 50, max: max + 50}), weight: 1},
);
const windows = (max: number) => fc.oneof(fc.constantFrom(0, 1, max, max + 1), fc.integer({min: 0, max: max + 2}))
  .chain(n => fc.array(windowArb, {minLength: n, maxLength: n}));
const inside = (value: number, min: number, max: number) => value >= min && value <= max;
const goal = (constraints: Goal['constraints']): Goal => ({
  kind: 'plan', goal: '完成演示', day: '明天', time: '18:00', soft: [], constraints,
  tasks: [{title: '整理术语表', output: '术语表', minutes: 30, effort: 'deep'}],
});

// Each case changes one field and keeps the rest valid, so another field cannot mask the result.
type Case = readonly [Record<string, unknown>, boolean];

describe('preference window and limit properties', () => {
  test('a time window accepts exactly two different 24-hour HH:MM clocks', () => {
    fc.assert(fc.property(clockPairArb, ([start, end]) => {
      expect(TimeWindowSchema.safeParse({start, end}).success).toBe(start !== end);
    }), pbtParams({seedOffset: 101}));
    fc.assert(fc.property(badClockArb, clockArb, fc.boolean(), (bad, good, first) => {
      const window = first ? {start: bad, end: good} : {start: good, end: bad};
      expect(TimeWindowSchema.safeParse(window).success).toBe(false);
    }), pbtParams({seedOffset: 102}));
  });

  test('hard preferences accept integer limits only inside their bounds, with the longest slot never below the shortest', () => {
    const cases = fc.oneof(
      around(30, 480).map((v): Case => [{dailyCapMinutes: v}, inside(v, 30, 480)]),
      around(0, 60).map((v): Case => [{bufferMinutes: v}, inside(v, 0, 60)]),
      around(15, 90).map((v): Case => [{slotMinMinutes: v, slotMaxMinutes: 120}, inside(v, 15, 90)]),
      around(20, 120).map((v): Case => [{slotMinMinutes: 15, slotMaxMinutes: v}, inside(v, 20, 120)]),
      fc.tuple(fc.integer({min: 15, max: 90}), fc.integer({min: 20, max: 120}))
        .map(([min, max]): Case => [{slotMinMinutes: min, slotMaxMinutes: max}, max >= min]),
      fc.constantFrom('dailyCapMinutes', 'bufferMinutes', 'slotMinMinutes', 'slotMaxMinutes')
        .chain(field => fc.double({min: 0.01, max: 0.99, noNaN: true}).map((f): Case => [{[field]: base[field] + f}, false])),
    );
    fc.assert(fc.property(cases, ([change, valid]) => {
      expect(HardPreferencesSchema.safeParse({...base, ...change}).success).toBe(valid);
    }), pbtParams({seedOffset: 103, numRuns: 300}));
  });

  test('per-plan constraints keep daily cap, buffer and window counts inside fixed limits and reject unknown fields', () => {
    const cases = fc.oneof(
      around(30, 480).map((v): Case => [{dailyCapMinutes: v}, inside(v, 30, 480)]),
      around(0, 60).map((v): Case => [{bufferMinutes: v}, inside(v, 0, 60)]),
      windows(6).map((w): Case => [{deepWorkWindows: w}, inside(w.length, 1, 6)]),
      windows(6).map((w): Case => [{lightWindows: w}, w.length <= 6]),
      fc.constantFrom('timeZone', 'slotMinMinutes', 'calendarId').map((key): Case => [{[key]: 'x'}, false]),
    );
    fc.assert(fc.property(cases, ([change, valid]) => {
      expect(PlanConstraints.safeParse(change).success).toBe(valid);
    }), pbtParams({seedOffset: 105, numRuns: 300}));
    const allValid = fc.record({
      quietHours: windowArb,
      dailyCapMinutes: fc.integer({min: 30, max: 480}),
      bufferMinutes: fc.integer({min: 0, max: 60}),
      deepWorkWindows: fc.array(windowArb, {minLength: 1, maxLength: 6}),
      lightWindows: fc.array(windowArb, {maxLength: 6}),
    }, {requiredKeys: []});
    fc.assert(fc.property(allValid, c => {
      expect(PlanConstraints.safeParse(c).success).toBe(true);
    }), pbtParams({seedOffset: 108}));
  });

  test('plan preferences override only the supplied fields and never change the base', () => {
    const constraints = fc.record({
      quietHours: windowArb,
      dailyCapMinutes: fc.integer({min: 30, max: 480}),
      bufferMinutes: fc.integer({min: 0, max: 60}),
      deepWorkWindows: fc.array(windowArb, {minLength: 1, maxLength: 6}),
      lightWindows: fc.array(windowArb, {maxLength: 6}),
    }, {requiredKeys: []});
    const before = structuredClone(base);
    fc.assert(fc.property(constraints, c => {
      expect(planPreferences(base, goal(c))).toEqual({...base, ...c});
      expect(base).toEqual(before);
    }), pbtParams({seedOffset: 106}));
    fc.assert(fc.property(fc.constantFrom('UTC', 'Asia/Tokyo', 'America/New_York'), timeZone => {
      expect(() => planPreferences({...base, timeZone}, goal({}))).toThrow('UTC+8');
    }), pbtParams({seedOffset: 107, numRuns: 10}));
  });
});
