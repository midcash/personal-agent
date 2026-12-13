import assert from 'node:assert/strict';
import {describe, test} from 'vitest';
import fc from 'fast-check';
import {
  DEFAULT_TIME_ZONE,
  addDays,
  instant,
  nowInDefaultZone,
  range,
  resolveWhen,
  zonedClock,
} from '../src/core/calendar-time.ts';
import {pbtParams} from './pbt-config.ts';

const FIXED_ZONES = ['Etc/GMT-8', 'UTC', 'Asia/Tokyo', 'Asia/Kolkata', 'Asia/Kathmandu'] as const;
const DST_ZONES = ['America/New_York', 'Europe/London', 'Australia/Sydney', 'Pacific/Auckland'] as const;
const ALL_ZONES = [...FIXED_ZONES, ...DST_ZONES] as const;

const MIN_EPOCH_SEC = Math.floor(Date.parse('2000-01-01T00:00:00Z') / 1000);
const MAX_EPOCH_SEC = Math.floor(Date.parse('2040-12-31T23:59:59Z') / 1000);

const epochMsSecArb = fc.integer({min: MIN_EPOCH_SEC, max: MAX_EPOCH_SEC}).map(sec => sec * 1000);

const validYmdArb = fc
  .integer({min: 0, max: 47_481}) // 1970-01-01 to 2099-12-31
  .map(days => new Date(days * 86_400_000).toISOString().slice(0, 10));

const validHhMmArb = fc
  .tuple(fc.integer({min: 0, max: 23}), fc.integer({min: 0, max: 59}))
  .map(([h, m]) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);

const validDayTokenArb = fc.constantFrom<'today' | 'tomorrow' | 'dayAfterTomorrow'>(
  'today',
  'tomorrow',
  'dayAfterTomorrow',
);

describe('calendar-time property tests', () => {
  test('wall times normalize equivalent fractions before checking DST gaps and overlaps', () => {
    const clock = zonedClock(DEFAULT_TIME_ZONE);
    const ny = zonedClock('America/New_York');
    for (const [fraction, normalized] of [
      ['', ''], ['.000', ''], ['.1', '.100'], ['.12', '.120'], ['.120', '.120'], ['.123', '.123'],
    ]) {
      const wall = '2026-12-12T09:00:00' + fraction;
      const start = '2026-12-12T09:00:00' + normalized + '+08:00';
      assert.equal(clock.resolve(wall), start);
      assert.deepEqual(resolveWhen({absolute: wall}), {ok: true, start});
      assert.throws(() => ny.resolve('2026-03-08T02:30:00' + fraction), /不存在或有歧义/);
      assert.throws(() => ny.resolve('2026-11-01T01:30:00' + fraction), /不存在或有歧义/);
    }
    assert.throws(() => clock.resolve('2026-12-12T09:00:00.1234'));
  });

  test('zonedClock.format round-trips through instant across fixed and DST time zones', () => {
    fc.assert(
      fc.property(epochMsSecArb, fc.constantFrom(...ALL_ZONES), (ms, tz) => {
        const clock = zonedClock(tz);
        const formatted = clock.format(ms);
        assert.equal(instant(formatted), ms, `Expected instant(${formatted}) === ${ms} in ${tz}`);
      }),
      pbtParams({numRuns: 200, seedOffset: 1}),
    );
  });

  test('zonedClock.resolve is a strict inverse of format on fixed-offset time zones', () => {
    fc.assert(
      fc.property(epochMsSecArb, fc.constantFrom(...FIXED_ZONES), (ms, tz) => {
        const clock = zonedClock(tz);
        const formatted = clock.format(ms);
        const wall = formatted.slice(0, 19);
        assert.equal(clock.resolve(wall), formatted);
      }),
      pbtParams({numRuns: 150, seedOffset: 2}),
    );
  });

  test('zonedClock.resolve in DST zones either round-trips exact wall time or rejects gaps/ambiguities', () => {
    // Explicit deterministic anchors so a broken resolver that rejects everything (or accepts gaps/overlaps) fails immediately.
    const ny = zonedClock('America/New_York');
    assert.throws(() => ny.resolve('2026-03-08T02:30:00'), /不存在或有歧义/);
    assert.throws(() => ny.resolve('2026-11-01T01:30:00'), /不存在或有歧义/);
    assert.equal(ny.resolve('2026-03-08T01:30:00'), '2026-03-08T01:30:00-05:00');
    assert.equal(ny.resolve('2026-03-08T03:30:00'), '2026-03-08T03:30:00-04:00');
    assert.equal(ny.resolve('2026-11-01T02:30:00'), '2026-11-01T02:30:00-05:00');

    const london = zonedClock('Europe/London');
    assert.throws(() => london.resolve('2026-03-29T01:30:00'), /不存在或有歧义/);
    assert.throws(() => london.resolve('2026-10-25T01:30:00'), /不存在或有歧义/);
    assert.equal(london.resolve('2026-07-15T12:00:00'), '2026-07-15T12:00:00+01:00');

    // Focus heavily around DST transition months (Mar, Apr, Oct, Nov) plus general dates.
    const dstWallArb = fc
      .record({
        year: fc.integer({min: 2020, max: 2035}),
        month: fc.constantFrom(3, 4, 10, 11, 1, 7),
        day: fc.integer({min: 1, max: 28}),
        hour: fc.integer({min: 0, max: 23}),
        minute: fc.integer({min: 0, max: 59}),
        second: fc.constantFrom(0, 30, 59),
      })
      .map(
        ({year, month, day, hour, minute, second}) =>
          `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T` +
          `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`,
      );

    let resolvedCount = 0;
    fc.assert(
      fc.property(dstWallArb, fc.constantFrom(...DST_ZONES), (wall, tz) => {
        const clock = zonedClock(tz);
        let resolved: string | undefined;
        try {
          resolved = clock.resolve(wall);
        } catch (error) {
          assert.match(error instanceof Error ? error.message : String(error), /不存在或有歧义/);
          return;
        }
        resolvedCount++;
        // When resolved succeeds, formatting the parsed instant must reproduce the exact same wall time & offset.
        assert.equal(resolved.slice(0, 19), wall);
        assert.equal(clock.format(instant(resolved)), resolved);
      }),
      pbtParams({numRuns: 200, seedOffset: 3}),
    );
    assert.ok(resolvedCount > 0, 'Expected random DST samples to exercise valid resolutions');
  });

  test('nowInDefaultZone matches Etc/GMT-8 wall clock and preserves exact millisecond epoch', () => {
    const anyMsArb = fc.integer({min: MIN_EPOCH_SEC * 1000, max: MAX_EPOCH_SEC * 1000});
    const utc8Clock = zonedClock(DEFAULT_TIME_ZONE);

    fc.assert(
      fc.property(anyMsArb, ms => {
        const formatted = nowInDefaultZone(ms);
        assert.ok(formatted.endsWith('+08:00'), `Expected +08:00 suffix, got ${formatted}`);
        assert.equal(Date.parse(formatted), ms);
        assert.equal(instant(formatted), ms);
        const secMs = Math.floor(ms / 1000) * 1000;
        assert.equal(formatted.slice(0, 19), utc8Clock.format(secMs).slice(0, 19));
      }),
      pbtParams({numRuns: 150, seedOffset: 4}),
    );
  });

  test('instant rejects offset-less timestamps and calendar-overflow dates', () => {
    assert.throws(() => instant('2026-12-12T01:00:00.0001Z'));
    assert.deepEqual(resolveWhen({absolute: '2026-12-12T01:00:00.12Z', durationMinutes: 1}), {
      ok: true, start: '2026-12-12T09:00:00.120+08:00', end: '2026-12-12T09:01:00.120+08:00',
    });
    const nonLeapYearArb = fc.integer({min: 2001, max: 2099}).filter(y => !(y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)));
    const overflowDateArb = fc.oneof(
      nonLeapYearArb.map(y => `${y}-02-29`),
      fc.integer({min: 2000, max: 2099}).map(y => `${y}-02-30`),
      fc.tuple(fc.integer({min: 2000, max: 2099}), fc.constantFrom('04', '06', '09', '11')).map(([y, m]) => `${y}-${m}-31`),
      fc.tuple(fc.integer({min: 2000, max: 2099}), fc.integer({min: 13, max: 99})).map(([y, m]) => `${y}-${String(m).padStart(2, '0')}-01`),
      fc.tuple(fc.integer({min: 2000, max: 2099}), fc.integer({min: 1, max: 12})).map(([y, m]) => `${y}-${String(m).padStart(2, '0')}-32`),
    );

    fc.assert(
      fc.property(overflowDateArb, validHhMmArb, (badDate, hhmm) => {
        assert.throws(() => instant(`${badDate}T${hhmm}:00+08:00`), /日期时间无效/);
      }),
      pbtParams({numRuns: 150, seedOffset: 5}),
    );

    fc.assert(
      fc.property(validYmdArb, validHhMmArb, (date, hhmm) => {
        assert.throws(() => instant(`${date}T${hhmm}:00`), /请提供含时区偏移的完整日期时间/);
      }),
      pbtParams({numRuns: 100, seedOffset: 6}),
    );
  });

  test('range accepts strictly increasing instants and rejects equal or inverted intervals', () => {
    const utc8Clock = zonedClock(DEFAULT_TIME_ZONE);
    fc.assert(
      fc.property(epochMsSecArb, epochMsSecArb, (a, b) => {
        const startIso = utc8Clock.format(a);
        const endIso = utc8Clock.format(b);
        if (b > a) {
          assert.deepEqual(range(startIso, endIso), [a, b]);
        } else {
          assert.throws(() => range(startIso, endIso), /结束时间必须晚于开始时间/);
        }
      }),
      pbtParams({numRuns: 150, seedOffset: 7}),
    );
  });

  test('addDays satisfies identity, inverse, additivity, and exact UTC day delta', () => {
    const deltaArb = fc.integer({min: -1000, max: 1000});
    fc.assert(
      fc.property(validYmdArb, deltaArb, deltaArb, (date, d1, d2) => {
        assert.equal(addDays(date, 0), date);
        assert.equal(addDays(addDays(date, d1), -d1), date);
        assert.equal(addDays(addDays(date, d1), d2), addDays(date, d1 + d2));

        const shifted = addDays(date, d1);
        const diffDays = (Date.parse(`${shifted}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000;
        assert.equal(diffDays, d1);
      }),
      pbtParams({numRuns: 200, seedOffset: 8}),
    );
  });

  test('resolveWhen is total on arbitrary and boundary-year structured inputs and enforces duration conservation and mutual exclusion', () => {
    // Explicit 0000/9999 boundary-year regressions: never throw uncaught and never emit unparseable 6-digit years.
    for (const [edgeCase, nowMs, expectedReason] of [
      [{date: '-000001-01', time: '10:00'}, Date.parse('2026-12-07T00:00:00Z'), '日期格式无效'],
      [{date: '9999-12-31', time: '23:30', durationMinutes: 60}, Date.parse('2026-12-07T00:00:00Z'), '日期时间无效'],
      [{absolute: '0000-01-01T01:00:00+14:00', durationMinutes: 10}, Date.parse('2026-12-07T00:00:00Z'), '日期时间无效'],
      [{absolute: '9999-12-31T20:00:00Z'}, Date.parse('2026-12-07T00:00:00Z'), '日期时间无效'],
      [{day: 'tomorrow', time: '10:00'}, Date.parse('9999-12-31T10:00:00+08:00'), '日期时间无效'],
    ] as const) {
      const res = resolveWhen(edgeCase, nowMs, DEFAULT_TIME_ZONE);
      assert.equal(res.ok, false, `Expected out-of-range year spec ${JSON.stringify(edgeCase)} to fail gracefully`);
      if (!res.ok) assert.equal(res.reason, expectedReason);
    }

    // 1. Totality: both arbitrary values and domain-shaped fuzzy records (including extreme years) must never throw
    //    and any ok:true output must be strictly parseable by instant().
    const boundaryDateArb = fc.oneof(
      validYmdArb,
      fc.constantFrom('0000-01-01', '9999-12-31', '-000001-01', '2026-02-29', '2026-13-01', ''),
    );
    const boundaryAbsoluteArb = fc.oneof(
      fc.constantFrom(
        '0000-01-01T00:00:00Z',
        '0000-01-01T01:00:00+14:00',
        '9999-12-31T20:00:00Z',
        '9999-12-31T23:59:59+08:00',
        '2026-03-08T02:30:00',
        'not-a-date',
      ),
      epochMsSecArb.map(ms => zonedClock(DEFAULT_TIME_ZONE).format(ms)),
    );
    const structuredWhenArb = fc.record(
      {
        day: fc.oneof(validDayTokenArb, fc.constantFrom('yesterday', '', 123)),
        date: fc.oneof(boundaryDateArb, fc.constant(null)),
        time: fc.oneof(validHhMmArb, fc.constantFrom('24:00', '9:00', '23:30', '00:00', 42)),
        absolute: fc.oneof(boundaryAbsoluteArb, fc.constant(null)),
        offsetMinutes: fc.oneof(fc.integer({min: -600_000, max: 600_000}), fc.constantFrom(1.5, Number.NaN, '10')),
        durationMinutes: fc.oneof(fc.integer({min: -10, max: 600_000}), fc.constantFrom(60, 525_600, 0, 1.5, '60')),
      },
      {requiredKeys: []},
    );

    const boundaryNowMsArb = fc.oneof(
      epochMsSecArb,
      fc.constantFrom(
        Date.parse('0000-01-01T00:00:00Z'),
        Date.parse('9999-12-31T23:00:00Z'),
      ),
    );

    fc.assert(
      fc.property(fc.oneof(structuredWhenArb, fc.anything()), boundaryNowMsArb, (input, nowMs) => {
        const res = resolveWhen(input, nowMs, DEFAULT_TIME_ZONE);
        assert.equal(typeof res.ok, 'boolean');
        if (res.ok) {
          assert.equal(typeof res.start, 'string');
          const startMs = instant(res.start);
          if (res.end !== undefined) {
            assert.ok(instant(res.end) > startMs);
          }
        } else {
          assert.equal(typeof res.reason, 'string');
          assert.ok(res.reason.length > 0);
        }
      }),
      pbtParams({numRuns: 250, seedOffset: 9}),
    );

    // 2. Valid relative-day specs conserve exact date offset, wall time, and durationMinutes.
    const dayOffsets = {today: 0, tomorrow: 1, dayAfterTomorrow: 2} as const;
    const utc8Clock = zonedClock(DEFAULT_TIME_ZONE);
    fc.assert(
      fc.property(
        epochMsSecArb,
        validDayTokenArb,
        validHhMmArb,
        fc.option(fc.integer({min: 1, max: 525_600}), {nil: undefined}),
        (nowMs, day, time, durationMinutes) => {
          const input = durationMinutes === undefined ? {day, time} : {day, time, durationMinutes};
          const res = resolveWhen(input, nowMs, DEFAULT_TIME_ZONE);
          assert.equal(res.ok, true);
          if (!res.ok) return;

          const expectedDate = addDays(utc8Clock.format(nowMs).slice(0, 10), dayOffsets[day]);
          assert.equal(res.start.slice(0, 10), expectedDate);
          assert.equal(res.start.slice(11, 16), time);
          if (durationMinutes === undefined) {
            assert.equal(res.end, undefined);
          } else {
            assert.ok(res.end !== undefined);
            assert.equal(instant(res.end) - instant(res.start), durationMinutes * 60_000);
          }
        },
      ),
      pbtParams({numRuns: 150, seedOffset: 10}),
    );

    // 3. Conflicting time specifications are always rejected.
    const conflictSpecArb = fc.oneof(
      fc.record({day: validDayTokenArb, date: validYmdArb, time: validHhMmArb}),
      fc.record({day: validDayTokenArb, time: validHhMmArb, offsetMinutes: fc.integer({min: -1000, max: 1000})}),
      fc.record({
        offsetMinutes: fc.integer({min: -1000, max: 1000}),
        absolute: epochMsSecArb.map(ms => utc8Clock.format(ms)),
      }),
      fc.record({
        date: validYmdArb,
        time: validHhMmArb,
        absolute: epochMsSecArb.map(ms => utc8Clock.format(ms)),
      }),
    );
    fc.assert(
      fc.property(conflictSpecArb, epochMsSecArb, (spec, nowMs) => {
        const res = resolveWhen(spec, nowMs, DEFAULT_TIME_ZONE);
        assert.equal(res.ok, false);
      }),
      pbtParams({numRuns: 120, seedOffset: 11}),
    );
  });
});
