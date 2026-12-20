import {expect, test} from 'vitest';
import {ProposalInput, QueryWindow, resolveDate} from '../src/core/planning.ts';

test('relative dates resolve once per supplied turn on both sides of UTC+8 midnight', () => {
  const reference = Date.parse('2028-02-28T15:59:59.999Z');
  expect(resolveDate({offsetDays: 1}, reference).date).toBe('2028-02-29');
  expect(resolveDate({offsetDays: 1}, reference + 1).date).toBe('2028-03-01');
  expect(resolveDate({weekday: 1, weekOffset: 1}, reference).date).toBe('2028-03-06');
});

test('deadline cannot drift by offset or be invented for an event without one', () => {
  const input = {
    summary: '计划',
    changes: [{kind: 'create', title: '阅读', start: '2027-01-01T14:00:00+08:00', end: '2027-01-01T16:00:00+08:00'}],
  };
  expect(ProposalInput.parse(input)).not.toHaveProperty('deadline');
  expect(ProposalInput.parse({...input, deadline: '2027-01-01T08:00:00Z'}).deadline).toBe(
    '2027-01-01T16:00:00.000+08:00',
  );
  expect(ProposalInput.safeParse({...input, deadline: '2027-01-01T07:59:00Z'}).success).toBe(false);
});

test('calendar range rejects invalid dates, impossible offsets and calendar selection', () => {
  const window = {start: '2027-02-01T14:00:00+08:00', end: '2027-02-03T16:00:00+08:00'};
  expect(QueryWindow.safeParse({...window, end: '2027-02-29T16:00:00+08:00'}).success).toBe(false);
  expect(QueryWindow.safeParse({...window, end: '2027-02-03T16:00:00+30:00'}).success).toBe(false);
  expect(QueryWindow.safeParse({...window, calendarId: 'other'}).success).toBe(false);
});
