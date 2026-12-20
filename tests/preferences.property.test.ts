import {describe, expect, test} from 'vitest';
import fc from 'fast-check';
import {DEFAULT_HARD_PREFERENCES as base, HardPreferencesSchema, TimeWindowSchema} from '../src/core/schemas.ts';
import {pbtParams} from './pbt-config.ts';

const pad = (n: number) => String(n).padStart(2, '0');
const clockArb = fc.tuple(fc.integer({min: 0, max: 23}), fc.integer({min: 0, max: 59})).map(([h, m]) => pad(h) + ':' + pad(m));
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
const inside = (value: number, min: number, max: number) => value >= min && value <= max;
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
});
