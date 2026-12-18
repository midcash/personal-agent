import {expect, test} from 'vitest';
import type {LocalTask} from '../src/core/console-contracts.ts';
import {checkProgress, TurnIntentSchema, type ProgressClaim} from '../src/core/turn-intent.ts';

// The model's reading is given. These tests check what the server accepts from it, never how text is parsed.
// The original sentences are real-model cases in scripts/check-intent-real.ts.
const tasks: LocalTask[] = ['接口联调', '整理讲稿', '模拟面试', '晚间阅读'].map((title, id) => ({
  title, id: String(id), version: 2, progress: 'unknown', pending: true,
}));
const [joint, script, interview, reading] = tasks;
const claim = (task: LocalTask, quote: string, fields: Omit<ProgressClaim, 'task' | 'quote'> = {}): ProgressClaim =>
  ({task, quote, ...fields});

test('REVIEW-02: several quoted corrections are recorded, and completion leaves nothing to schedule', () => {
  const text = '联调实际花了 60 分钟，正常流程通了，异常处理还要半小时。脚本写完了，模拟面试是线下做的，也完成了。';
  const result = checkProgress(text, [
    claim(joint, '联调实际花了 60 分钟', {actualMinutes: 60}),
    claim(joint, '异常处理还要半小时', {remainingMinutes: 30, remainingWork: '异常处理'}),
    claim(script, '脚本写完了', {progress: 'done'}),
    claim(interview, '模拟面试是线下做的，也完成了', {progress: 'done'}),
  ]);
  expect(result).toEqual({changes: [
    {id: '0', version: 2, title: '接口联调', progress: 'partial', actualMinutes: 60, remainingMinutes: 30, remainingWork: '异常处理'},
    {id: '1', version: 2, title: '整理讲稿', progress: 'done', remainingMinutes: 0},
    {id: '2', version: 2, title: '模拟面试', progress: 'done', remainingMinutes: 0},
  ]});
});

test('REVIEW-02: states stay distinct and actual time alone never implies completion', () => {
  const text = '联调用了一小时，脚本还没开始。模拟面试的进度不确定。阅读做了一半，还剩二十分钟。';
  const result = checkProgress(text, [
    claim(joint, '联调用了一小时', {actualMinutes: 60}), claim(script, '脚本还没开始', {progress: 'not-started'}),
    claim(interview, '模拟面试的进度不确定', {progress: 'unknown'}),
    claim(reading, '阅读做了一半，还剩二十分钟', {progress: 'partial', remainingMinutes: 20}),
  ]);
  expect(result.changes.map(({id, progress, actualMinutes, remainingMinutes}) => ({id, progress, actualMinutes, remainingMinutes})))
    .toEqual([
      {id: '0', progress: undefined, actualMinutes: 60, remainingMinutes: undefined},
      {id: '1', progress: 'not-started', actualMinutes: undefined, remainingMinutes: undefined},
      {id: '2', progress: 'unknown', actualMinutes: undefined, remainingMinutes: undefined},
      {id: '3', progress: 'partial', actualMinutes: undefined, remainingMinutes: 20},
    ]);
  expect(result.question).toBeUndefined();
});

test.each([['脚本没完成。', '脚本完成了'], ['联调完成了', '联调已经完成'], ['阅读做了一半', '阅读完成了']])('REVIEW-02: a claim not quoted from the message is never recorded: %s', (text, quote) => {
  const result = checkProgress(text, [claim(joint, quote, {progress: 'done'})]);
  expect(result.changes).toEqual([]);
  expect(result.question).toBeTruthy();
  expect(result.clarifyIds).toEqual(['0']);
});

test('REVIEW-02: an open question withholds completion and clears an old estimate, other clear claims stay', () => {
  const text = '联调完成了，但我不确定，实际花了 60 分钟。脚本写完了。';
  const result = checkProgress(text, [
    claim({...joint, remainingMinutes: 45}, '联调完成了', {progress: 'done'}),
    claim({...joint, remainingMinutes: 45}, '实际花了 60 分钟', {actualMinutes: 60}),
    claim(script, '脚本写完了', {progress: 'done'}),
  ], {question: '联调是否已经完成？', tasks: [joint]});
  expect(result.changes).toEqual([
    {id: '0', version: 2, title: '接口联调', actualMinutes: 60, remainingMinutes: null},
    {id: '1', version: 2, title: '整理讲稿', progress: 'done', remainingMinutes: 0},
  ]);
  expect(result).toMatchObject({question: '联调是否已经完成？', clarifyIds: ['0']});
  const estimated = {...joint, remainingMinutes: 45};
  const unclear = checkProgress(text, [claim(estimated, '实际花了 60 分钟', {actualMinutes: 60})],
    {question: '边界测试还要多久？', tasks: [estimated]});
  expect(unclear.changes).toEqual([{id: '0', version: 2, title: '接口联调', actualMinutes: 60, remainingMinutes: null}]);
});

test('PLAN-01: a quoted subwork label replaces the previous estimate, an unquoted label is dropped', () => {
  const estimated = {...joint, remainingMinutes: 45};
  const text = '联调实际花了60分钟，边界测试还要半小时。';
  const quoted = checkProgress(text, [claim(estimated, '边界测试还要半小时', {remainingMinutes: 30, remainingWork: '边界测试'})]);
  expect(quoted.changes).toEqual([{id: '0', version: 2, title: '接口联调', remainingMinutes: 30, remainingWork: '边界测试'}]);
  const invented = checkProgress(text, [claim(estimated, '边界测试还要半小时', {remainingMinutes: 30, remainingWork: '收尾'})]);
  expect(invented.changes).toEqual([{id: '0', version: 2, title: '接口联调', remainingMinutes: 30}]);
});

test('PLAN-01: contradictory values for one task ask and clear the estimate instead of keeping either', () => {
  const text = '联调实际花了60分钟，边界测试还要半小时，异常处理还要半小时。';
  const twoLabels = checkProgress(text, [
    claim(joint, '边界测试还要半小时', {remainingMinutes: 30, remainingWork: '边界测试'}),
    claim(joint, '异常处理还要半小时', {remainingMinutes: 30, remainingWork: '异常处理'}),
  ]);
  expect(twoLabels.changes).toEqual([{id: '0', version: 2, title: '接口联调', remainingMinutes: null}]);
  expect(twoLabels.clarifyIds).toEqual(['0']);
  const doneButMore = checkProgress('脚本还要半小时，脚本已经完成了', [
    claim(script, '脚本还要半小时', {remainingMinutes: 30}), claim(script, '脚本已经完成了', {progress: 'done'}),
  ]);
  expect(doneButMore.changes).toEqual([]);
  expect(doneButMore.question).toContain('整理讲稿');
});

test('decision 1: a contradicted field is recorded from neither claim, in either order', () => {
  // Shrunk from the property test (seeds 20261918 and 20261919).
  const text = '联调花了半小时，不对，联调其实完全没花时间，还要 30 分钟';
  const a = claim(joint, '联调花了半小时', {actualMinutes: 30, progress: 'partial'});
  const b = claim(joint, '联调其实完全没花时间', {actualMinutes: 0});
  const c = claim(joint, '还要 30 分钟', {remainingMinutes: 30});
  for (const claims of [[a, b, c], [c, b, a], [b, a, c]]) {
    const result = checkProgress(text, claims);
    expect(result.changes).toEqual([{id: '0', version: 2, title: '接口联调', progress: 'partial', remainingMinutes: null}]);
    expect(result).toMatchObject({question: expect.stringContaining('接口联调'), clarifyIds: ['0']});
  }
});

test('conflicting evidence prompts for clarification instead of recording both', () => {
  const result = checkProgress('联调实际花了30分钟，完全没开始。', [
    claim(joint, '联调实际花了30分钟，完全没开始', {actualMinutes: 30, progress: 'not-started'}),
  ]);
  expect(result.changes).toEqual([]);
  expect(result.question).toContain('还没开始');
});

test('decision 1: reopening finished work asks first, unless the last question asked about that task', () => {
  const finished = {...joint, progress: 'done' as const, remainingMinutes: 0};
  const claims = [claim(finished, '联调其实只做了一半', {progress: 'partial'})];
  const asked = checkProgress('联调其实只做了一半。', claims);
  expect(asked.changes).toEqual([]);
  expect(asked).toMatchObject({question: expect.stringContaining('之前已完成'), clarifyIds: ['0']});
  expect(checkProgress('联调其实只做了一半。', claims, undefined, ['0']).changes)
    .toEqual([{id: '0', version: 2, title: '接口联调', progress: 'partial', remainingMinutes: null}]);
  const more = checkProgress('还要 30 分钟', [claim(finished, '还要 30 分钟', {remainingMinutes: 30})], undefined, ['0']);
  expect(more.changes).toEqual([{id: '0', version: 2, title: '接口联调', progress: 'partial', remainingMinutes: 30}]);
  // A question about finished work leaves it untouched.
  expect(checkProgress('联调可能还要改', [claim(finished, '联调可能还要改', {actualMinutes: 5})],
    {question: '联调还需要继续吗？', tasks: [finished]}).changes).toEqual([]);
});

test('the reading schema admits only references, enums, whole minutes, clock times and short quotes', () => {
  const accepted = [
    {kind: 'goal'}, {kind: 'task', title: '研究一下 MCP 协议'},
    {kind: 'progress', items: [{task: 't1', quote: '联调完成了', progress: 'done', actualMinutes: null}], ask: null},
    {kind: 'shift', event: null, minutes: 30}, {kind: 'shift', event: 'e2', day: '明天', time: '15:00'},
    {kind: 'parallel', host: 'e1', task: null, activity: '听播客', hostKind: 'walking', activityKind: 'listening', minutes: 30},
  ];
  for (const reading of accepted) expect(TurnIntentSchema.safeParse(reading).success, JSON.stringify(reading)).toBe(true);
  expect(TurnIntentSchema.parse(accepted[2])).toEqual({kind: 'progress', items: [{task: 't1', quote: '联调完成了', progress: 'done'}]});
  // A goal reading keeps only its kind, so a date the model adds never reaches the server.
  expect(TurnIntentSchema.parse({kind: 'goal', day: '2026-12-16'})).toStrictEqual({kind: 'goal'});
  const rejected = [
    {kind: 'move'}, {kind: 'shift', event: 'evt-123', minutes: 30},
    {kind: 'shift', event: 'e1', minutes: 30.5}, {kind: 'shift', event: 'e1', until: '25:00'},
    {kind: 'shift', event: 'e2', day: '下周一', time: '15:00'}, {kind: 'shift', event: 'e2', date: '2026-12-16', time: '15:00'},
    {kind: 'progress', items: [{task: '接口联调', quote: '完成了', progress: 'done'}]},
    {kind: 'progress', items: [{task: 't1', quote: '完成了', progress: 'finished'}]},
    {kind: 'progress', items: [{task: 't1', quote: '', progress: 'done'}]},
    {kind: 'progress', items: [{task: 't1', quote: '还要', remainingMinutes: -5}]},
    {kind: 'parallel', host: 'e1', hostKind: 'car', activityKind: 'listening'},
    {kind: 'parallel', host: 'e1', hostKind: 'seated', activityKind: 'reading', compatible: true},
  ];
  for (const reading of rejected) expect(TurnIntentSchema.safeParse(reading).success, JSON.stringify(reading)).toBe(false);
});
