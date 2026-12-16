import {randomUUID} from 'node:crypto';
import {test, expect, onTestFinished} from 'vitest';
import type {SessionState} from '../src/core/console-contracts.ts';
import {createConsole} from '../src/runtime/console/routes.ts';

function fixture(diagnostics = false) {
  const logs: unknown[] = [];
  const app = createConsole({env: {}, diagnostics, log: entry => logs.push(entry)});
  onTestFinished(async () => { await app.close(); });
  const root = '/api/console/sessions';
  async function send(path = '', payload: object = {}, method: 'POST' | 'PATCH' = 'POST') {
    const res = await app.inject({method, url: root + path, payload});
    expect(res.statusCode, res.body).toBe(200);
    return res.json<SessionState & {runId: string}>();
  }
  const message = (s: SessionState, text: string, eventId = randomUUID()) =>
    send('/' + s.id + '/messages', {eventId, text});
  const decide = (s: SessionState, action = 'confirm') => {
    const {id, version} = s.plans.at(-1)!;
    return send('/' + s.id + '/actions', {eventId: randomUUID(), proposalId: id, version, action});
  };
  return {app, logs, root, send, message, decide};
}

test('Console GOAL-01 CAL-01 REC-01: confirmation, readback, isolation and duplicate delivery', async () => {
  const {send, message, decide, logs} = fixture();
  const a = await send();
  const b = await send();
  const eventId = randomUUID();
  const ask = await message(a, '准备私有演示', eventId);
  expect(ask.messages[0].text).toContain('补充');
  expect((await message(a, '准备私有演示', eventId)).messages).toHaveLength(1);
  const offered = await message(a, '后天 18:00 前完成');
  expect(offered.status).toBe('offered');
  expect(offered.calendar.study).toHaveLength(0);
  const result = await decide(offered);
  expect(result.status).toBe('done');
  expect(result.calendar.study.map(e => e.id)).toEqual(result.plans[0].slots.map(t => t.eventId));
  expect(result.messages.at(-1)).toMatchObject({writes: 4, verified: 4});
  expect((await decide(offered)).calendar.study).toEqual(result.calendar.study);
  const other = await message(b, '后天 18:00 前完成');
  expect(other.calendar.study).toHaveLength(0);
  expect((await decide(other,'reject')).status).toBe('invalid');
  expect(JSON.stringify(logs)).not.toContain('私有演示');
});

test('Console rejects foreign origins, unconfigured models, invalid input and non-dev diagnostics', async () => {
  const {app, root} = fixture();
  for (const headers of [{origin: 'https://example.org'}, {host: 'other.test'}]) {
    expect((await app.inject({url: root, headers})).statusCode).toBe(403);
  }
  expect((await app.inject({url: root, method: 'POST', payload: {model: 'flash'}})).statusCode).toBe(503);
  expect((await app.inject({url: root, method: 'POST', payload: {data: '.'}})).statusCode).toBe(400);
  expect((await app.inject({url: '/diagnostics/sessions/x/state'})).statusCode).toBe(404);
});

test('CAL-03: manual calendar event invalidates v1, no writes until v2 is confirmed', async () => {
  const {app, send, message, decide} = fixture();
  const state = await message(await send(), '后天 18:00 前准备演示');
  const {start, end} = state.plans[0].slots[0];
  const blocked = await send('/'+state.id+'/calendar/events', {start, end, title: '会议'});
  expect(blocked.plans[0].slots[0].conflict).toBe(true);
  const next = await decide(state);
  expect(next.plans.map(p=>p.status)).toEqual(['invalid','offered']);
  expect(next.calendar.study).toHaveLength(0);
  expect((await decide(state)).calendar.study).toHaveLength(0);
  const done = await decide(next);
  expect(done.status).toBe('done');
  expect(done.calendar.primary).toEqual(blocked.calendar.primary);
  const days = await app.inject({url:'/api/console/days?anchor=2026-12-31&count=7&offset=7'});
  expect(days.json()[0]).toBe('2027-01-04');
});
