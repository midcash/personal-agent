import {randomUUID} from 'node:crypto';
import {expect, onTestFinished, test} from 'vitest';
import {createConsole} from '../src/runtime/console/routes.ts';
import type {SessionState} from '../src/core/console-contracts.ts';

async function fixture() {
  const app = createConsole({env: {}, mode: 'dev', log() {}});
  onTestFinished(() => app.close());
  const root = '/api/console/sessions';
  const state = (await app.inject({method: 'POST', url: root, payload: {}})).json<SessionState>();
  async function request(path: string, payload: object, method: 'POST' | 'PATCH' | 'DELETE' = 'POST') {
    const r = await app.inject({method, url: root + '/' + state.id + path, payload});
    expect(r.statusCode, r.body).toBe(200);
    return r.json<SessionState>();
  }
  const say = (text: string) => request('/messages', {eventId: randomUUID(), text});
  const approve = (s: SessionState) =>
    request('/actions', {
      action: 'confirm',
      eventId: randomUUID(),
      proposalId: s.plans.at(-1)!.id,
      version: s.plans.at(-1)!.version,
    });
  return {state, say, request, approve};
}

test('new Console has no invented profile, reads time and agenda without making a proposal', async () => {
  const {state, say} = await fixture();
  expect(state.preferences).toBeUndefined();
  expect(state.soft).toEqual([]);
  const reply = await say('明天忙吗？');
  expect(reply.messages[0].tools).toEqual(['get_time', 'list_events']);
  expect(reply.plans).toEqual([]);
  expect(reply.calendar.events).toEqual([]);
});

test('only a structured action may commit, then a native tool can move the same event', async () => {
  const {say, approve} = await fixture();
  const offered = await say('明天下午安排一小时阅读');
  expect(offered.plans[0]?.changes).toHaveLength(1);
  expect(offered.messages[0].tools).toContain('submit_calendar_proposal');
  const text = await say('确认 ' + offered.plans[0].id);
  expect(text.calendar.events).toEqual([]);
  expect(text.status).toBe('offered');
  const created = await approve(offered);
  const event = created.calendar.events[0];
  expect(event).toMatchObject({title: '阅读', version: 1, locked: false});
  const moved = await say('把阅读挪到后天下午');
  const tools = moved.messages.at(-1)!.tools!;
  expect(tools).toContain('list_events');
  expect(tools.indexOf('list_events')).toBeLessThan(tools.indexOf('submit_calendar_proposal'));
  expect(moved.plans.map(p => p.status)).toEqual(['done', 'offered']);
  expect(moved.plans[1].changes[0]).toMatchObject({kind: 'update', before: event, expectedVersion: 1, id: event.id});
  expect(moved.calendar.events).toEqual([event]);
  const result = await approve(moved);
  expect(result.plans.map(p => p.changes[0].eventId)).toEqual([event.id, event.id]);
  expect(result.calendar.events).toHaveLength(1);
  expect(result.calendar.events[0]).toMatchObject({id: event.id, version: 2, start: moved.plans[1].changes[0].start});
  expect(result.messages.at(-1)).toMatchObject({verified: 1, writes: 1, tools: []});
  expect((await approve(moved)).calendar.events).toEqual(result.calendar.events);
});

test.each(['lock', 'edit', 'delete'])(
  'calendar %s between proposal and confirmation invalidates update',
  async kind => {
    const {say, request, approve} = await fixture();
    const created = await approve(await say('明天下午安排一小时阅读'));
    const evt = created.calendar.events[0];
    const moved = await say('把阅读挪到后天下午');
    const user = await request(
      '/calendar/events/' + evt.id,
      kind === 'delete'
        ? {expectedVersion: 1}
        : {expectedVersion: 1, ...(kind === 'lock' ? {locked: true} : {title: '调整'})},
      kind === 'delete' ? 'DELETE' : 'PATCH',
    );
    const after = await approve(moved);
    expect(after.status).toBe('invalid');
    expect(after.calendar).toEqual(user.calendar);
    expect(after.messages.at(-1)).toMatchObject({writes: 0, verified: 0});
  },
);

test('replanning the reading example after a conflict keeps the original subject', async () => {
  const {say, request, approve} = await fixture();
  const original = await say('明天下午安排一小时阅读');
  await request('/faults', {kind: 'conflict'});
  expect((await approve(original)).status).toBe('invalid');
  const revised = await say('请根据最新日历重新规划上一份已失效的草案。');
  expect(revised.status).toBe('offered');
  expect(revised.plans[1].changes).toMatchObject([{title: '阅读'}]);
  expect(revised.plans[1].changes[0].start).not.toBe(original.plans[0].changes[0].start);
});
