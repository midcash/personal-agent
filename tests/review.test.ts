import {expect, test} from 'vitest';
import type {Exchange, LocalEvent, LocalTask} from '../src/core/console-contracts.ts';
import {DEFAULT_TIME_ZONE} from '../src/core/calendar-time.ts';
import {buildReview, parseProgress} from '../src/control-plane/review.ts';

const tasks: LocalTask[] = ['接口联调','整理讲稿','模拟面试','晚间阅读'].map((title, id) => ({
  title, id:String(id), version:2, progress:'unknown', pending:true,
}));
const at = (time:string) => '2026-12-31T'+time+':00+08:00';
const message: Exchange = {
  runId:'review-2026-12-31', kind:'review', text:'', user:'', outcome:'review', at:at('22:00'),
  elapsedMs:0, writes:0, verified:0, reviewFrom:'2026-12-31', reviewThrough:'2026-12-31',
};
const original: LocalEvent = {
  id:'a', taskId:'0', title:'联调', version:1, source:'agent', start:at('14:30'), end:at('15:15'),
  timeZone:DEFAULT_TIME_ZONE, calendarId:'local', locked:false, parallel:false, updatedAt:at('09:00'), deleted:false,
};

test('REVIEW-01 PLAN-01: evidence distinguishes 45 planned, 75 adjusted, 60 actual and 30 left', () => {
  const moved = {...original, version:2, end:at('15:45')};
  const regular = {...original, id:'b', title:'动车', taskId:undefined};
  const summary = buildReview(message, [moved,regular], [
    {...tasks[0],progress:'partial',actualMinutes:60,remainingMinutes:30}, ...tasks.slice(1),
  ], () => [original,moved], {a:'用户反馈超时'});
  for (const part of ['45 分钟','75 分钟','实际投入 60 分钟','剩余 30 分钟','用户反馈超时','部分完成','暂无屏幕']) {
    expect(summary).toContain(part);
  }
  expect(summary).not.toMatch(/动车|阅读|我看到|已完成/);
});

test('REVIEW-03: missed reviews only surface still pending tasks once per task', () => {
  const summary = buildReview({...message, at:'2027-01-02T09:00:00+08:00'}, [
    original, {...original,id:'b',taskId:'1'}, {...original,id:'c',taskId:'2'},
  ], [tasks[0], {...tasks[1],progress:'done'}, {...tasks[2],pending:false}], () => []);
  expect(summary).toContain('接口联调');
  expect(summary).toContain('待确认');
  expect(summary).not.toMatch(/讲稿|模拟面试|活动记录/);
});

test('REVIEW-03 REVIEW-01: a catch-up through tonight includes today in full and only unresolved history', () => {
  const today = {...original, start:'2027-01-01T09:00:00+08:00',end:'2027-01-01T10:00:00+08:00'};
  const summary = buildReview({...message, at:'2027-01-01T23:00:00+08:00', reviewThrough:'2027-01-01'}, [
    original, {...original,id:'b',taskId:'1'}, {...original,id:'c',taskId:'2'},
    {...today,id:'d',taskId:'2'}, {...today,id:'e',taskId:'3'},
  ], [tasks[0], {...tasks[1], progress:'done'}, {...tasks[2],progress:'done',pending:false},
    {...tasks[3],pending:false}], () => [], {}, ['修复测试']);
  for (const part of ['接口联调','模拟面试 · 已完成','晚间阅读','暂无屏幕','修复测试','今日复盘']) {
    expect(summary).toContain(part);
  }
  expect(summary).not.toContain('讲稿');
  expect(summary.match(/12-31 14:30/g)).toHaveLength(1);
});

test.each([
  '联调实际花了 60 分钟，正常流程通了，异常处理还要半小时。脚本写完了，模拟面试是线下做的，也完成了。',
  '联调实际花了 60 分钟，异常处理还要半小时。脚本和线下面试都完成了。',
])('REVIEW-02: several progress corrections in one reply, including offline completion: %s', text => {
  const result = parseProgress(text, tasks);
  expect(result?.question).toBeUndefined();
  expect(result?.changes).toMatchObject([
    {id:'0',version:2,progress:'partial',actualMinutes:60,remainingMinutes:30},
    {id:'1',version:2,progress:'done',remainingMinutes:0},
    {id:'2',version:2,progress:'done',remainingMinutes:0},
  ]);
});

test('REVIEW-02: states stay distinct and actual time alone never implies completion', () => {
  const input = '联调用了一小时，脚本还没开始。模拟面试的进度不确定。阅读做了一半，还剩二十分钟。';
  const parsed = parseProgress(input, tasks);
  expect(parsed?.changes).toMatchObject([
    {id:'0',actualMinutes:60},{id:'1',progress:'not-started'},{id:'2',progress:'unknown'},
    {id:'3',progress:'partial',remainingMinutes:20},
  ]);
  expect(parsed?.changes[0].progress).toBeUndefined();
  expect(parsed?.changes[0].remainingMinutes).toBeUndefined();
});

test.each([
  '脚本没完成。','模拟面试完成了吗？','脚本可能已经写完了。','如果联调完成了，请顺延。','希望今天脚本写完了。',
  '明天 15:00 前完成联调','脚本和模拟面试完成了','脚本还要半小时，脚本已经完成了','脚本不用做了。','不是脚本写完了。',
])('ambiguous or non-assertive language never marks work done: %s', text => {
  expect(parseProgress(text,tasks)?.changes.some(x => x.progress === 'done')).not.toBe(true);
});

test('ambiguous short name prompts for the full name', () => {
  const result = parseProgress('联调完成了。',[...tasks,{...tasks[0],id:'b',title:'设备联调'}]);
  expect(result?.changes).toEqual([]);
  expect(result?.question).toContain('完整任务名');
});

test.each([
  '联调完成了，但我不确定。', '联调完成了，不过我还不太确定。', '我不确定，联调完成了。', '联调完成了，可能吧。',
  '我不确定联调完成了。',
])('REVIEW-02: uncertainty qualifies completion across clauses: %s', text => {
  const result = parseProgress(text + '脚本写完了。', tasks);
  expect(result?.changes).toMatchObject([{id:'1',progress:'done'}]);
  expect(result?.question).toBeTruthy();
  expect(result?.clarifyIds).toEqual(['0']);
});

test('REVIEW-02: explicit uncertainty about a different task preserves a clear completion', () => {
  const result = parseProgress('联调完成了，脚本进度不确定。', tasks);
  expect(result?.changes).toMatchObject([{id:'0',progress:'done'},{id:'1',progress:'unknown'}]);
  expect(result?.clarifyIds).toBeUndefined();
});

test('REVIEW-02: a named malformed duration identifies the requested follow-up without updating the task', () => {
  const result = parseProgress('脚本还要一到两小时', tasks);
  expect(result?.changes).toEqual([]);
  expect(result?.question).toBeTruthy();
  expect(result?.clarifyIds).toEqual(['1']);
});

test('PLAN-01: new subwork duration replaces a previous estimate without a predefined prefix', () => {
  const result = parseProgress('联调实际花了60分钟，边界测试还要半小时。', [{...tasks[0],remainingMinutes:45}]);
  expect(result?.changes).toMatchObject([
    {id:'0',progress:'partial',actualMinutes:60,remainingWork:'边界测试',remainingMinutes:30},
  ]);
  expect(result?.question).toBeUndefined();
});

test('TASK-01: a unique short name identifies an existing task, a shared name requires clarification', () => {
  const task = {...tasks[0],title:'研究一下 MCP 协议'};
  expect(parseProgress('MCP 还需半小时', [task])?.changes).toMatchObject([{id:'0',remainingMinutes:30}]);
  const phrase = parseProgress('MCP 协议还需半小时', [task]);
  expect(phrase?.changes).toMatchObject([{id:'0',remainingMinutes:30}]);
  expect(phrase?.changes[0].remainingWork).toBeUndefined();
  expect(parseProgress('协议完成了', [task])?.changes).toMatchObject([{id:'0',progress:'done'}]);
  const ambiguous = parseProgress('MCP 完成了', [task,{...tasks[1],title:'测试 MCP 接口'}]);
  expect(ambiguous?.changes).toEqual([]);
  expect(ambiguous?.question).toContain('完整任务名');
  expect(parseProgress('MCPX 完成了', [task])?.changes.some(change=>change.progress==='done')).not.toBe(true);
});

test.each([
  '联调实际花了60分钟，边界测试还要一到两小时。', '联调实际花了60分钟，边界测试约需半小时。',
  '联调实际花了60分钟，边界测试还要半小时左右。', '联调实际花了60分钟，边界测试还要30分钟或45分钟。',
  '联调实际花了60分钟，边界测试要 30min。', '联调实际花了60分钟，边界测试半天。',
])('PLAN-01: unparsed durations never reuse an old remainder: %s', text => {
  const result = parseProgress(text, [{...tasks[0],remainingMinutes:45}]);
  expect(result?.question).toBeTruthy();
  expect(result?.changes).toMatchObject([{id:'0',actualMinutes:60,remainingMinutes:null}]);
});

test('REVIEW-02: subwork with multiple possible owners needs clarification', () => {
  const result = parseProgress('联调和脚本都做了一半，收尾测试还要半小时。', tasks);
  expect(result?.question).toBeTruthy();
  expect(result?.changes.some(change=>change.remainingMinutes===30)).toBe(false);
});

test('PLAN-01: two distinct subwork estimates cannot overwrite each other even if their durations match', () => {
  const result = parseProgress('联调实际花了60分钟，边界测试还要半小时，异常处理还要半小时。', tasks);
  expect(result?.question).toBeTruthy();
  expect(result?.changes.some(change=>change.remainingMinutes===30)).toBe(false);
  expect(result?.clarifyIds).toEqual(['0']);
});

test('REVIEW-02: ambiguous new subject cannot be bound to the preceding task', () => {
  const result = parseProgress('联调实际花了60分钟，MCP还要半小时。', [
    ...tasks,{...tasks[0],id:'4',title:'研究 MCP 协议'},{...tasks[1],id:'5',title:'测试 MCP 接口'},
  ]);
  expect(result?.question).toContain('完整任务名');
  expect(result?.changes).toMatchObject([{id:'0',actualMinutes:60}]);
  expect(result?.clarifyIds).not.toEqual(['0']);
});

test.each([
  '周五 18:00 前完成分布式并行计算作业', '明天下午安排 MCP 学习 30 分钟', '希望明天花半小时研究 MCP 协议',
  '明天 18:00 前把旧数据迁移到新库', '明天 15:00 前完成联调','请帮我安排半小时联调',
  '周五前完成分布式计算，大概花半小时', 'MCP 明天安排 30 分钟', '研究 MCP 协议，明天安排半小时', 'MCP 计划花半小时',
])('GOAL-01: progress parsing leaves planning input alone: %s', text => {
  expect(parseProgress(text, [...tasks,{...tasks[1],title:'研究 MCP 协议'}])).toBeUndefined();
});

test('explicit corrections can reopen work without inheriting the previous zero remainder', () => {
  const result = parseProgress('联调其实只做了一半。', [{...tasks[0],progress:'done',remainingMinutes:0}]);
  expect(result?.changes).toMatchObject([{id:'0',progress:'partial',remainingMinutes:null}]);
});

test('conflicting evidence prompts for clarification instead of recording both', () => {
  const result = parseProgress('联调实际花了30分钟，完全没开始。', tasks);
  expect(result?.changes).toEqual([]);
  expect(result?.question).toContain('还没开始');
});
