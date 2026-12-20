import fc from 'fast-check';
import {expect, test} from 'vitest';
import {ToolTime, ProposalInput, QueryWindow, resolveDate} from '../src/core/planning.ts';
import {pbtParams} from './pbt-config.ts';

const now = Date.parse('2026-12-31T23:59:00+08:00');
const day = 86_400_000;

test('get_time anchors weekdays and relative days to the UTC+8 turn, including year boundaries', () => {
  fc.assert(
    fc.property(fc.integer({min: -365, max: 365}), fc.integer({min: 1, max: 7}), (n, weekday) => {
      const date = (days: number) => new Date(now + days * day + 8 * 3600_000).toISOString().slice(0, 10);
      expect(resolveDate({offsetDays: n}, now).date).toEqual(date(n));
      expect(resolveDate({weekday, weekOffset: n % 50}, now).date).toEqual(date(weekday - 4 + 7 * (n % 50)));
      expect(ToolTime.safeParse({weekday, offsetDays: n}).success).toBe(false);
      expect(ToolTime.safeParse({weekOffset: n}).success).toBe(false);
    }),
    pbtParams({seedOffset: 120}),
  );
});

test('list_events accepts only bounded nonempty ranges', () => {
  fc.assert(
    fc.property(fc.integer({min: -3, max: 60}), n => {
      const start = new Date(now).toISOString();
      const end = new Date(now + n * day).toISOString();
      expect(QueryWindow.safeParse({start, end}).success).toBe(n > 0 && n <= 31);
    }),
    pbtParams({seedOffset: 121}),
  );
});

test('a proposal cannot carry authority, a deadline before an event end or a forged update', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('approval', 'locked', 'source', 'idempotencyKey', 'status', 'eventId'),
      fc.integer({min: -100, max: 100}),
      (key, minutes) => {
        const op = {
          kind: 'create',
          title: '学习',
          start: '2027-01-01T10:00:00+08:00',
          end: '2027-01-01T11:00:00+08:00',
        };
        const input = {summary: '计划', changes: [op]};
        const deadline = new Date(Date.parse(op.end) + minutes * 60_000).toISOString();
        expect(ProposalInput.safeParse({...input, deadline}).success).toBe(minutes >= 0);
        expect(ProposalInput.safeParse({...input, [key]: true}).success).toBe(false);
        expect(ProposalInput.safeParse({...input, changes: [{...op, [key]: true}]}).success).toBe(false);
        expect(ProposalInput.safeParse({...input, changes: [{...op, kind: 'update'}]}).success).toBe(false);
      },
    ),
    pbtParams({seedOffset: 122}),
  );
});

test('declared task totals and equal durations bind new tasks without counting moves or filling gaps', () => {
  fc.assert(
    fc.property(fc.integer({min: 1, max: 7}), fc.integer({min: 5, max: 55}), (taskCount, minutesEach) => {
      const time = (h: number, m: number) =>
        '2027-01-02T' + String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':00+08:00';
      const tasks = Array.from({length: taskCount}, (_, i) => ({
        kind: 'create',
        title: '阶段 ' + i,
        start: time(10 + i, 0),
        end: time(10 + i, minutesEach),
      }));
      const move = {
        kind: 'update',
        id: 'move',
        expectedVersion: 1,
        title: '阅读',
        start: time(18, 0),
        end: time(19, 0),
      };
      const proposal = {summary: '安排', taskCount, minutesEach, changes: [...tasks, move]};
      expect(ProposalInput.safeParse(proposal).success).toBe(true);
      expect(ProposalInput.safeParse({...proposal, taskCount: taskCount + 1}).success).toBe(false);
      expect(ProposalInput.safeParse({...proposal, minutesEach: minutesEach + 1}).success).toBe(false);
      const extra = {kind: 'create', title: '另加一项', start: move.start, end: move.end};
      expect(ProposalInput.safeParse({...proposal, minutesEach: undefined, changes: [...tasks, extra]}).success).toBe(
        false,
      );
    }),
    pbtParams({seedOffset: 124}),
  );
});

test('deadline limits every new task in a mixed batch and every move in a move-only batch', () => {
  const at = (minutes: number) =>
    '2027-01-02T' +
    String(Math.floor(minutes / 60)).padStart(2, '0') +
    ':' +
    String(minutes % 60).padStart(2, '0') +
    ':00+08:00';
  const deadline = at(18 * 60);
  fc.assert(
    fc.property(fc.integer({min: 0, max: 90}), fc.boolean(), (n, reverse) => {
      const task = {kind: 'create', title: '面试', start: at(14 * 60), end: at(15 * 60)};
      const move = {
        kind: 'update',
        id: 'event',
        expectedVersion: 1,
        title: '阅读',
        start: at(19 * 60 + n),
        end: at(20 * 60 + n),
      };
      const within = {...move, id: 'second', start: at(17 * 60), end: deadline};
      const valid = (...changes: object[]) =>
        ProposalInput.safeParse({
          summary: '计划',
          deadline,
          changes: reverse ? changes.reverse() : changes,
        }).success;
      expect(valid(task, move)).toBe(true);
      expect(valid(within)).toBe(true);
      expect(valid(within, move)).toBe(false);
      expect(valid(task, move, {...task, start: at(17 * 60), end: deadline})).toBe(true);
      expect(valid(task, move, {...task, start: at(17 * 60), end: at(18 * 60 + 1)})).toBe(false);
    }),
    pbtParams({seedOffset: 125}),
  );
});
