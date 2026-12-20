import assert from 'node:assert/strict';
import {describe, expectTypeOf, test} from 'vitest';
import type {Decision} from '../src/core/console-contracts.ts';
import {
  CalendarEventSchema,
  DEFAULT_HARD_PREFERENCES,
  HardPreferencesSchema,
  SoftStyleMemorySchema,
} from '../src/core/schemas.ts';

describe('core zod schemas', () => {
  test('requires the payload associated with each kind of planning input', () => {
    expectTypeOf<{action:'confirm'}>().not.toExtend<Decision>();
    expectTypeOf<{action:'delete';proposalId:string;version:number}>().not.toExtend<Decision>();
    expectTypeOf<{action:'confirm';proposalId:string;version:number}>().toExtend<Decision>();
  });

  test('preferences and calendar events require a named time zone', () => {
    const event = {id: '1', calendarId: 'c', title: 'x', start: '2026-01-01T00:00:00Z', end: '2026-01-01T01:00:00Z'};
    for (const [timeZone, valid] of [['No/SuchZone', false], ['+08:00', false], ['Asia/Shanghai', true], ['UTC', true]] as const) {
      assert.equal(HardPreferencesSchema.safeParse({...DEFAULT_HARD_PREFERENCES, timeZone}).success, valid);
      assert.equal(CalendarEventSchema.safeParse({...event, timeZone}).success, valid);
    }
  });

  test('metadata timestamps use the clock’s calendar bounds and millisecond precision', () => {
    for (const [time, valid] of [
      ['2024-02-29T23:59:59.001+08:00', true], ['2026-02-29T00:00:00Z', false],
      ['2026-01-01T00:00:00.1234Z', false], ['2026-01-01T24:00:00Z', false],
    ] as const) {
      assert.equal(SoftStyleMemorySchema.safeParse({updatedAt: time}).success, valid);
    }
  });

  test('validates default hard preferences and rejects inverted slot bounds or malformed windows', () => {
    const parsed = HardPreferencesSchema.parse(DEFAULT_HARD_PREFERENCES);
    assert.equal(parsed.dailyCapMinutes, 120);

    assert.throws(() =>
      HardPreferencesSchema.parse({
        ...DEFAULT_HARD_PREFERENCES,
        slotMinMinutes: 60,
        slotMaxMinutes: 30,
      }),
    );

    assert.throws(() =>
      HardPreferencesSchema.parse({
        ...DEFAULT_HARD_PREFERENCES,
        deepWorkWindows: [{start: '25:00', end: '26:00'}],
      }),
    );
  });
});
