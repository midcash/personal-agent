import {test, expect} from 'vitest';
import fc from 'fast-check';
import {pbtParams} from './pbt-config.ts';
import {DEFAULT_HARD_PREFERENCES as base} from '../src/core/schemas.ts';
import {IntentSchema, resolveDeadline, reviewGoal, schedule, stillFits, type Goal, type Plan} from '../src/core/planning.ts';

const now = Date.parse('2026-12-31T08:00:00+08:00');
const goal: Goal = {
  kind: 'plan', goal: '完成演示', day: '下周一', time: '18:00', soft: ['术语表'], constraints: {},
  tasks: [
    {title: '熟悉接口', output: '术语表', minutes: 45, effort: 'deep'},
    {title: '联调', output: '可运行脚本', minutes: 45, effort: 'deep'},
    {title: '模拟', output: '演示录像', minutes: 45, effort: 'light'},
  ],
};
const deadline = resolveDeadline(goal, now);
/** The clarification reviewGoal asks for, if any. */
const needsClarification = (candidate: Goal, source: string, prefs: typeof base) => {
  const reviewed = reviewGoal(candidate, source, prefs);
  return typeof reviewed === 'string' ? reviewed : undefined;
};
const empty = {busy: [], study: []};

test('PREF-01 fractional hours must agree with the exact number of minutes', () => {
  fc.assert(fc.property(fc.integer({min: 5, max: 80}), tenths => {
    const source = '下周一 18:00 截止，每日上限 ' + (tenths / 10).toFixed(1) + ' 小时';
    const check = (dailyCapMinutes: number) =>
      needsClarification({...goal, constraints: {dailyCapMinutes}}, source, base);
    expect(check(tenths * 6)).toBeUndefined();
    expect(check(tenths * 6 + 1)).toBeTruthy();
  }), pbtParams());
});

test('PREF-01 ambiguous durations and contradictory one-sided windows need clarification', () => {
  const check = (source: string, constraints: Goal['constraints']) =>
    needsClarification({...goal, constraints}, '下周一 18:00 截止，' + source, base);
  expect(check('每日上限 1.01 小时', {dailyCapMinutes: 60})).toBeTruthy();
  expect(check('每天最多 1.5 小时，缓冲 0.25 小时', {dailyCapMinutes: 90, bufferMinutes: 15})).toBeUndefined();
  expect(check('21 点后不排', {quietHours: {start: '21:00', end: '07:00'}})).toBeTruthy();
  expect(check('晚上 9 点以后不要安排，上午 11 点前别排', {quietHours: {start: '21:00', end: '11:00'}})).toBeUndefined();
});

test('PREF-01 a later clear answer resolves an ambiguous quiet-hours turn', () => {
  const candidate = {...goal, constraints: {quietHours: {start: '21:00', end: '11:00'}}};
  expect(needsClarification(candidate, '下周一 18:00 截止，晚上勿扰\n21:00 到 11:00 勿扰', base)).toBeUndefined();
  expect(needsClarification(goal, '下周一 18:00 截止，不要在晚上9点后安排任务', base)).toBeTruthy();
  expect(needsClarification(candidate, '下周一 18:00 截止，晚上9点后不排且上午11点前别排', base)).toBeUndefined();
});

test('PREF-01 a ban must not be interpreted as evidence for the deadline clock', () => {
  expect(needsClarification({...goal, time:'21:00', constraints:{quietHours:{start:'21:00',end:'08:30'}}},
    '下周一前提交，晚上9点后不排任务', base)).toBeTruthy();
});

test('GOAL-01 dates are server-resolved and the model cannot request a write', () => {
  expect(deadline).toEqual('2027-01-04T18:00:00+08:00');
  expect(resolveDeadline({...goal, day: '明天'}, now)).toBe('2027-01-01T18:00:00+08:00');
  expect(() => resolveDeadline({...goal, day: '2027-02-29'}, now)).toThrow();
  expect(IntentSchema.safeParse({...goal, approved: true}).success).toBe(false);
  expect(IntentSchema.safeParse({...goal, tasks: [{...goal.tasks[0], output: ''}]}).success).toBe(false);
});

test('PREF-01 applies overnight silence, buffers, existing events and daily limits across days', () => {
  const prefs = {...base, quietHours: {start: '22:00', end: '10:00'}};
  const busy = [{start: '2026-12-31T09:00:00+08:00', end: '2026-12-31T10:05:00+08:00'}];
  const snapshot = {busy, study: []};
  const slots = schedule(goal, now, deadline, prefs, snapshot, () => 'key')!;
  expect(slots.map(s => s.start.slice(0,16))).toEqual(['2026-12-31T10:20', '2026-12-31T14:30', '2027-01-01T10:00']);
  const plan: Plan = {goal, deadline, preferences: prefs, base, slots, id: '1', version: 1, status: 'offered'};
  expect(stillFits(plan, now, snapshot)).toBe(true);
  expect(stillFits(plan, now, {busy: [slots[1]], study: []})).toBe(false);
  const study = [{...slots[2], id: 'other', calendarId: 'study', timeZone: base.timeZone}];
  expect(stillFits(plan, now, {busy, study})).toBe(false);
  expect(schedule(goal, now, '2026-12-31T23:00:00+08:00', prefs, snapshot, () => 'key')).toBeUndefined();
  expect(schedule(goal, now, '2026-12-31T23:00:00+08:00', {...prefs, dailyCapMinutes: 135}, snapshot, () => 'key')).toHaveLength(3);
  expect(schedule(goal, now, deadline, {...prefs, slotMaxMinutes: 40}, empty, () => 'key')).toBeUndefined();
});
