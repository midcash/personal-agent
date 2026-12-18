import {expect, test} from 'vitest';
import {instant} from '../src/core/calendar-time.ts';
import type {ChangeItem, LocalEvent, LocalTask} from '../src/core/console-contracts.ts';
import {DEFAULT_HARD_PREFERENCES as prefs} from '../src/core/schemas.ts';
import {fitsAdjustment} from '../src/core/adjustment-rules.ts';
import {continueTomorrow, handleOverlap, parallel, shiftDay, type Situation, type Suggestion} from '../src/core/replanning.ts';

const at = (time: string, day = 18) => '2026-12-' + day + 'T' + time + ':00.000+08:00';
const event = (title: string, start: string, end: string, patch: Partial<LocalEvent> = {}): LocalEvent => ({
  id: title, title, start: at(start), end: at(end), source: 'user', calendarId: 'local', timeZone: prefs.timeZone,
  version: 1, locked: false, deleted: false, parallel: false, updatedAt: at('08:00'), ...patch,
});
const task = (title: string, patch: Partial<LocalTask> = {}): LocalTask => ({
  id: title, title, pending: true, progress: 'unknown', version: 1, remainingMinutes: 30, ...patch,
});
const context = (events: LocalEvent[], tasks: LocalTask[] = []): Situation => ({
  events, tasks, prefs, now: instant(at('09:00')), constraints: new Map(),
});
function changes(result: Suggestion) {
  if (typeof result === 'string') throw new Error(result);
  return result.items;
}

function afternoon() {
  const events = [
    event('接口联调', '14:30', '15:15', {taskId:'a'}),
    event('整理脚本', '15:30', '16:00', {taskId:'b'}),
    event('模拟面试', '16:15', '16:45', {taskId:'c'}),
    event('晚间阅读', '20:30', '21:00', {taskId:'d'}),
  ];
  const ctx = context(events, events.map(e => task(e.title, {id:e.taskId, pending:false})));
  ctx.now = instant(at('15:30')) + 1;
  ctx.prefs = {...prefs, slotMaxMinutes:75, dailyCapMinutes:165};
  return ctx;
}

test('DAY-02: bound and named extensions keep the same chain after the scheduled start, without retargeting', () => {
  const ctx = afternoon();
  const items = changes(shiftDay(ctx, '整体顺延 30 分钟', '接口联调'));
  expect(items.map(i => [i.id, i.start, i.end])).toEqual([
    ['接口联调', at('14:30'), at('15:45')], ['整理脚本', at('16:00'), at('16:30')], ['模拟面试', at('16:45'), at('17:15')],
  ]);
  expect(changes(shiftDay(ctx, '联调延长到 15:45'))).toEqual(items);
  expect(typeof shiftDay(ctx, '整体顺延 30 分钟', 'missing')).toBe('string');
  expect(typeof shiftDay(ctx, '整体顺延 30 分钟')).toBe('string');
  const withDuration = {...ctx, events:[...ctx.events, event('自由活动 30 分钟', '10:00', '10:30')]};
  expect(changes(shiftDay(withDuration, '整体顺延 30 分钟', '接口联调'))).toEqual(items);
  for (const started of [{progress:'partial' as const}, {actualMinutes:5}, {progress:'done' as const}]) {
    const tasks = ctx.tasks.map(t => t.id === 'b' ? {...t, ...started} : t);
    expect(typeof shiftDay({...ctx, tasks}, '整体顺延 30 分钟', '接口联调')).toBe('string');
  }
});

test('DAY-02: a short original gap is widened to the required buffer at each step', () => {
  const ctx = afternoon();
  ctx.now = instant(at('15:10'));
  ctx.events[1] = {...ctx.events[1], start:at('15:20'), end:at('15:50')};
  ctx.events[2] = {...ctx.events[2], start:at('16:00'), end:at('16:30')};
  expect(changes(shiftDay(ctx, '联调延长到 15:45')).map(i => i.start))
    .toEqual([at('14:30'), at('16:00'), at('16:45')]);
});

test('CAL-02/03: confirming a standalone move cannot remove an ongoing or elapsed slot', () => {
  const ctx = afternoon();
  const [move] = changes(shiftDay({...ctx, now:instant(at('09:00'))}, '把整理脚本改到明天 15:00'));
  expect(fitsAdjustment(move, [], instant(at('15:29')), ctx.prefs)).toBe(true);
  for (const now of [ctx.now, instant(at('16:00')), instant(at('21:00'))]) {
    expect(fitsAdjustment(move, [], now, ctx.prefs)).toBe(false);
  }
});

test('CAL-03: revalidation checks a goal deadline, local preferences and effort as well as the global rules', () => {
  const item: ChangeItem = {taskId:'a', title:'阅读', start:at('15:00'), end:at('15:30'), effort:'deep'};
  const goal = {deadline:at('16:00'), effort:'deep' as const, preferences:prefs};
  const now = instant(at('10:00'));
  expect(fitsAdjustment(item, [], now, prefs, {goal})).toBe(true);
  expect(fitsAdjustment(item, [], now, prefs, {goal:{...goal, deadline:at('15:29')}})).toBe(false);
  expect(fitsAdjustment(item, [], now, prefs, {goal:{...goal, preferences:{...prefs, slotMinMinutes:35}}})).toBe(false);
  expect(fitsAdjustment({...item, effort:'light'}, [], now, prefs, {goal})).toBe(false);
});

test('CAL-06: a deep task stays deep and cannot use a light-only trip even by a short name', () => {
  const study = task('学习 MCP');
  const ctx = context([event('动车', '20:30', '21:30', {locked:true, parallel:true})], [study]);
  ctx.constraints.set(study.id, {deadline:at('22:00'), effort:'deep', preferences:prefs});
  expect(typeof parallel(ctx, '在动车上学习 MCP 30 分钟')).toBe('string');
  expect(typeof parallel(ctx, '在动车上安排 MCP 30 分钟')).toBe('string');
  ctx.events = [event('动车', '14:30', '16:00', {locked:true, parallel:true})];
  expect(changes(parallel(ctx, '在动车上安排 MCP 30 分钟'))[0]).toMatchObject({effort:'deep', taskId:study.id});
});

test('CAL-06: match ordinary learning activities, refuse ambiguous names and unsafe combinations', () => {
  const ctx = context([event('动车', '14:30', '16:00', {locked:true, parallel:true})],
    [task('研究 MCP 协议'), task('读书'), task('驾驶培训')]);
  expect(changes(parallel(ctx, '动车上安排 mcp'))[0]).toMatchObject({taskId:'研究 MCP 协议', parallelWith:'动车'});
  expect(changes(parallel(ctx, '动车上读书'))[0]).toMatchObject({taskId:'读书'});
  expect(typeof parallel(ctx, '动车上安排驾驶培训')).toBe('string');
  ctx.tasks.push(task('学习 MCP 工具'));
  expect(typeof parallel(ctx, '动车上安排 MCP 30 分钟')).toBe('string');
  ctx.events = [event('散步', '14:30', '16:00', {parallel:true})];
  expect(typeof parallel(ctx, '散步时读书 30 分钟')).toBe('string');
});

test('CAL-06: a linked travel task is the host and does not mask the requested quiet activity', () => {
  const ctx = context([event('动车', '14:30', '15:30', {parallel:true, taskId:'动车'})],
    [task('动车', {pending:false}), task('轻松刷题'), task('学习游泳')]);
  ctx.constraints.set('轻松刷题', {deadline:at('18:00'), effort:'light', preferences:prefs});
  expect(changes(parallel(ctx, '动车上轻松刷题'))[0]).toMatchObject({taskId:'轻松刷题', effort:'light'});
  expect(typeof parallel(ctx, '动车上学习游泳')).toBe('string');
});

test('CAL-07: mixed locked overlaps move only movable work, using earlier free time before the next day', () => {
  const ctx = context([
    event('会议', '16:00', '18:00', {locked:true}), event('锁定', '16:15', '16:45', {locked:true}),
    event('学习', '16:00', '16:30'),
  ]);
  const early = changes(handleOverlap(ctx, '会议'));
  expect(early).toHaveLength(1);
  expect(early[0]).toMatchObject({id:'学习', start:at('09:30'), end:at('10:00')});
  ctx.now = instant(at('15:45'));
  expect(changes(handleOverlap(ctx, '会议'))[0]).toMatchObject({id:'学习', start:at('09:30',19), end:at('10:00',19)});
});

test('CAL-07: fit an earlier slot ending after the old start, observing the exact buffer', () => {
  const ctx = context([
    event('会议', '16:25', '18:00', {locked:true}), event('学习', '16:00', '16:30'),
    event('出行', '14:00', '15:24', {locked:true}),
  ]);
  ctx.now = instant(at('15:30'));
  expect(changes(handleOverlap(ctx, '会议'))[0]).toMatchObject({id:'学习', start:at('15:39'), end:at('16:09')});
});

test('PLAN-01: split remaining work evenly within all caps even when today’s slot is still in progress', () => {
  const work = task('接口联调', {progress:'partial', remainingMinutes:60, pending:false});
  const ctx = context([event('接口联调', '09:30', '10:00', {taskId:work.id})], [work]);
  ctx.now = instant(at('09:45'));
  const items = changes(continueTomorrow(ctx, ctx.tasks, '2026-12-19'));
  expect(items.map(i => [i.taskId, i.start, i.end])).toEqual([
    [work.id, at('09:30',19), at('10:00',19)], [work.id, at('10:15',19), at('10:45',19)],
  ]);
  ctx.events.push({...ctx.events[0], id:'future', start:at('11:00',19), end:at('11:30',19)});
  expect(typeof continueTomorrow(ctx, ctx.tasks, '2026-12-19')).toBe('string');
});

test('PLAN-01: respect goal slot limits, conserve odd minutes, leave an impossible total unscheduled', () => {
  const work = task('实验', {remainingMinutes:91});
  const ctx = context([], [work]);
  ctx.constraints.set(work.id, {deadline:at('18:00',19), effort:'deep', preferences:{...prefs, slotMaxMinutes:35}});
  const items = changes(continueTomorrow(ctx, ctx.tasks, '2026-12-19'));
  expect(items.map(i => (instant(i.end) - instant(i.start)) / 60000)).toEqual([31,30,30]);
  work.remainingMinutes = 46;
  expect(typeof continueTomorrow(ctx, ctx.tasks, '2026-12-19')).toBe('string');
});
