import {expect, test} from 'vitest';
import type {Exchange, LocalEvent, LocalTask} from '../src/core/console-contracts.ts';
import {DEFAULT_TIME_ZONE} from '../src/core/calendar-time.ts';
import {buildReview} from '../src/control-plane/review.ts';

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
