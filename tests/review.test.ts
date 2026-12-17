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

test.each([
  '联调实际花了 60 分钟，正常流程通了，异常处理还要半小时。脚本写完了，模拟面试是线下做的，也完成了。',
  '联调实际花了 60 分钟，异常处理还要半小时。脚本和线下面试都完成了。',
])('REVIEW-02: several progress corrections in one reply, including offline completion', text => {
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

test('explicit corrections can reopen work without inheriting the previous zero remainder', () => {
  const result = parseProgress('联调其实只做了一半。', [{...tasks[0],progress:'done',remainingMinutes:0}]);
  expect(result?.changes).toMatchObject([{id:'0',progress:'partial',remainingMinutes:null}]);
});

test('conflicting evidence prompts for clarification instead of recording both', () => {
  const result = parseProgress('联调实际花了30分钟，完全没开始。', tasks);
  expect(result?.changes).toEqual([]);
  expect(result?.question).toContain('还没开始');
});
