import assert from 'node:assert/strict';
import {describe, test} from 'vitest';
import fc from 'fast-check';
import {
  CalendarDomainError,
  CalendarChangesSchema,
  assertBatchFits,
  canAgentMutateEvent,
  findOverlappingEvents,
  intervalsOverlap,
  validateSameDayInterval,
} from '../src/core/calendar.ts';
import {nowInDefaultZone} from '../src/core/calendar-time.ts';
import {pbtParams} from './pbt-config.ts';

const baseMs = Date.parse('2026-12-15T00:00:00+08:00');
const minuteInDayArb = fc.integer({min: 0, max: 23 * 60 + 50});

const sameDayIntervalArb = fc
  .tuple(fc.integer({min: 0, max: 6}), minuteInDayArb, fc.integer({min: 1, max: 180}))
  .filter(([, startMin, dur]) => startMin + dur < 24 * 60)
  .map(([dayOffset, startMin, dur]) => {
    const dayBase = baseMs + dayOffset * 86_400_000;
    return {
      start: nowInDefaultZone(dayBase + startMin * 60_000),
      end: nowInDefaultZone(dayBase + (startMin + dur) * 60_000),
    };
  });

describe('core calendar deterministic property tests', () => {
  test('CalendarChangesSchema rejects untrusted fields and final-state overlap is independent of order', () => {
    fc.assert(
      fc.property(sameDayIntervalArb, sameDayIntervalArb, fc.constantFrom('locked', 'approval', 'source', 'idempotencyKey'),
        (a, b, field) => {
          const first = {kind: 'create', title: 'A', ...a} as const;
          const second = {kind: 'create', title: 'B', ...b} as const;
          assert.ok(!CalendarChangesSchema.safeParse([{...first, [field]: 'injected'}]).success);
          for (const changes of [[first, second], [second, first]]) {
            assert.ok(CalendarChangesSchema.safeParse(changes).success);
            const validate = () => assertBatchFits(changes, [], baseMs - 1);
            if (Date.parse(a.start) < Date.parse(b.end) && Date.parse(b.start) < Date.parse(a.end)) {
              assert.throws(validate, err => err instanceof CalendarDomainError && err.code === 'overlap');
            } else {
              validate();
            }
          }
        }),
      pbtParams({numRuns: 100, seedOffset: 445}),
    );
  });

  test('moving an event frees its old slot in either batch order but cannot overlap another event', () => {
    fc.assert(
      fc.property(fc.integer({min: 0, max: 1100}), fc.integer({min: 1, max: 90}), fc.integer({min: 1, max: 50}),
        (start, duration, version) => {
          const at = (n: number) => nowInDefaultZone(baseMs + (start + n * duration) * 60_000);
          const original = {
            id: 'moved', version, title: '阅读', start: at(0), end: at(1), locked: false, source: 'user' as const,
            timeZone: 'Etc/GMT-8', createdAt: at(0), updatedAt: at(0),
          };
          const create = {kind: 'create', title: '面试', start: at(0), end: at(1)} as const;
          const move = {kind: 'update', id: original.id, expectedVersion: version, title: original.title,
            start: at(1), end: at(2)} as const;
          const busy = {...original, id: 'busy', locked: true, start: at(1), end: at(2)};
          for (const changes of [[create, move], [move, create]]) {
            assertBatchFits(changes, [original], baseMs - 1);
            assert.throws(() => assertBatchFits(changes, [original, busy], baseMs - 1),
              err => err instanceof CalendarDomainError && err.code === 'overlap');
          }
        }),
      pbtParams({numRuns: 60, seedOffset: 446}),
    );
  });

  test('intervalsOverlap is symmetric, reflexive, and false for touching half-open boundaries', () => {
    fc.assert(
      fc.property(sameDayIntervalArb, sameDayIntervalArb, (a, b) => {
        assert.equal(intervalsOverlap(a.start, a.end, a.start, a.end), true);
        assert.equal(
          intervalsOverlap(a.start, a.end, b.start, b.end),
          intervalsOverlap(b.start, b.end, a.start, a.end),
        );
      }),
      pbtParams({numRuns: 100, seedOffset: 410}),
    );

    // Explicitly construct touching adjacent half-open intervals [t0, t1) and [t1, t2).
    const adjacentPairArb = fc
      .tuple(fc.integer({min: 0, max: 6}), fc.integer({min: 0, max: 20 * 60}), fc.integer({min: 1, max: 120}), fc.integer({min: 1, max: 120}))
      .map(([dayOffset, startMin, dur1, dur2]) => {
        const dayBase = baseMs + dayOffset * 86_400_000;
        const t0 = nowInDefaultZone(dayBase + startMin * 60_000);
        const t1 = nowInDefaultZone(dayBase + (startMin + dur1) * 60_000);
        const t2 = nowInDefaultZone(dayBase + (startMin + dur1 + dur2) * 60_000);
        return {a: {start: t0, end: t1}, b: {start: t1, end: t2}};
      });

    fc.assert(
      fc.property(adjacentPairArb, ({a, b}) => {
        assert.equal(intervalsOverlap(a.start, a.end, b.start, b.end), false);
        assert.equal(intervalsOverlap(b.start, b.end, a.start, a.end), false);
      }),
      pbtParams({numRuns: 80, seedOffset: 415}),
    );
  });

  test('findOverlappingEvents excludes deleted events and self, and matches pairwise overlap', () => {
    const eventArb = fc.record({
      id: fc.stringMatching(/^ev-[a-z0-9]{1,6}$/),
      interval: sameDayIntervalArb,
      deleted: fc.boolean(),
    });

    fc.assert(
      fc.property(
        sameDayIntervalArb,
        fc.option(fc.stringMatching(/^ev-[a-z0-9]{1,6}$/), {nil: undefined}),
        fc.array(eventArb, {maxLength: 15}),
        (candidateInterval, candidateId, rawEvents) => {
          const events = rawEvents.map(item => ({
            id: item.id,
            start: item.interval.start,
            end: item.interval.end,
            deletedAt: item.deleted ? '2026-12-15T08:00:00+08:00' : undefined,
          }));
          const actual = findOverlappingEvents(
            {id: candidateId, start: candidateInterval.start, end: candidateInterval.end},
            events,
          );
          const expected = events
            .filter(
              e =>
                !e.deletedAt &&
                e.id !== candidateId &&
                intervalsOverlap(candidateInterval.start, candidateInterval.end, e.start, e.end),
            )
            .map(e => e.id);
          assert.deepEqual(actual, expected);
        },
      ),
      pbtParams({numRuns: 100, seedOffset: 420}),
    );
  });

  test('canAgentMutateEvent allows mutation if and only if event is active and unlocked', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.option(fc.constant('2026-12-15T10:00:00+08:00'), {nil: undefined}),
        (locked, deletedAt) => {
          assert.equal(canAgentMutateEvent({locked, deletedAt}), !locked && !deletedAt);
        },
      ),
      pbtParams({numRuns: 40, seedOffset: 430}),
    );
  });

  test('validateSameDayInterval accepts valid same-day UTC+8 intervals and rejects inverted or cross-day inputs', () => {
    fc.assert(
      fc.property(sameDayIntervalArb, ({start, end}) => {
        const [normStart, normEnd] = validateSameDayInterval(start, end);
        assert.equal(normStart.slice(0, 10), normEnd.slice(0, 10));
        assert.ok(normStart.endsWith('+08:00') && normEnd.endsWith('+08:00'));

        assert.throws(
          () => validateSameDayInterval(end, start),
          err => err instanceof CalendarDomainError && err.code === 'invalid_interval',
        );
        assert.throws(
          () => validateSameDayInterval(start, start),
          err => err instanceof CalendarDomainError && err.code === 'invalid_interval',
        );
      }),
      pbtParams({numRuns: 80, seedOffset: 440}),
    );

    assert.throws(
      () => validateSameDayInterval('2026-12-15T23:00:00+08:00', '2026-12-16T01:00:00+08:00'),
      err => err instanceof CalendarDomainError && err.code === 'invalid_interval',
    );
  });
});
