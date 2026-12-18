import {afterEach, expect, test} from 'vitest';
import type {TurnInput} from '../src/core/turn-intent.ts';
import {replanningHarness, type ReplanningHarness} from './replanning-harness.ts';

const at = (time: string, day = 18) => Date.parse('2026-12-' + day + 'T' + time + ':00+08:00');
const ref = (input: TurnInput, title: string) => input.tasks.find(t => t.title === title)!.ref;
let h: ReplanningHarness;
afterEach(() => h?.dispose());

test('decision 1: answering the question about finished work reopens it instead of asking again', async () => {
  h = replanningHarness(at('20:00'));
  h.calendar.agent.saveTask({requestId: 'seed', title: '接口联调'});
  const item = (quote: string, fields: object) => (input: TurnInput) =>
    ({kind: 'progress', items: [{task: ref(input, '接口联调'), quote, ...fields}]});
  await h.say('联调完成了', item('联调完成了', {progress: 'done'}), 'm1');
  expect(h.calendar.tasks()[0]).toMatchObject({progress: 'done', remainingMinutes: 0});

  const asked = await h.say('联调其实只做了一半', item('联调其实只做了一半', {progress: 'partial'}), 'm2');
  expect(asked?.text).toContain('之前已完成，现在需要继续吗？');
  expect(h.calendar.tasks()[0].progress).toBe('done');

  const answered = await h.say('需要，还要 30 分钟', item('还要 30 分钟', {remainingMinutes: 30}), 'm3');
  expect(answered?.text).not.toContain('之前已完成');
  expect(h.calendar.tasks()[0]).toMatchObject({progress: 'partial', remainingMinutes: 30});
});

test('DAY-02: an extension answer bound to the running event is refused once that event has changed', async () => {
  h = replanningHarness(at('15:00'));
  h.calendar.change({requestId: 'owner', action: 'save', title: '接口联调', start: '2026-12-18T14:30:00+08:00',
    end: '2026-12-18T15:15:00+08:00', locked: false, newTask: '接口联调'});
  const asked = await h.say('联调还要半小时', (input: TurnInput) =>
    ({kind: 'progress', items: [{task: ref(input, '接口联调'), quote: '联调还要半小时', remainingMinutes: 30}]}), 'm1');
  expect(asked?.text).toContain('顺延');
  const [running] = h.calendar.agenda().events;
  h.calendar.change({requestId: 'edit', action: 'save', id: running.id, version: running.version, title: '接口联调（改）'});
  const answer = await h.say('顺延 30 分钟', {kind: 'shift', event: null, minutes: 30}, 'm2');
  expect(answer).toMatchObject({text: '原日程或任务进度已变化，请重新指定要调整的日程。'});
  expect(h.session.plans()).toEqual([]);
});
