import {randomUUID} from 'node:crypto';
import {test, expect, onTestFinished} from 'vitest';
import type {SessionState} from '../src/core/console-contracts.ts';
import {createConsole} from '../src/runtime/console/routes.ts';

function fixture(diagnostics = false) {
  const logs: unknown[] = [];
  const app = createConsole({env: {}, development: true, diagnostics, log: entry => logs.push(entry)});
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
  expect(state.messages.at(-1)).toMatchObject({proposal: state.plans[0].id, text: ''});
  const {start, end} = state.plans[0].slots[0];
  const blocked = await send('/'+state.id+'/calendar/events', {start, end, title: '会议', requestId: randomUUID()});
  expect(blocked.plans[0].slots[0].conflict).toBe(true);
  const next = await decide(state);
  expect(next.plans.map(p=>p.status)).toEqual(['invalid','offered']);
  expect(next.messages.at(-1)).toMatchObject({proposal: next.plans[1].id, text: expect.stringContaining('失效')});
  expect(next.calendar.study).toHaveLength(0);
  expect((await decide(state)).calendar.study).toHaveLength(0);
  const done = await decide(next);
  expect(done.status).toBe('done');
  expect(done.calendar.primary).toEqual(blocked.calendar.primary);
  const days = await app.inject({url:'/api/console/days?anchor=2026-12-31&count=7&offset=7'});
  expect(days.json()[0]).toBe('2027-01-04');
});

test('Scenario fixtures go through planning and diagnostics read real state and isolated events', async () => {
  const {app, send, message, decide} = fixture(true);
  const goal = await send('',{scenario:'GOAL-01'});
  expect(goal.messages[0].outcome).toBe('clarify');
  expect((await message(goal,'后天 18:00')).status).toBe('offered');
  const pref = await send('',{scenario:'PREF-01'});
  expect(pref.plans[0].slots[0].output).toContain('术语表');
  expect(pref.plans[0].slots[0].start).toContain('T10:30');
  expect(pref.plans[0].preferences.dailyCapMinutes).toBe(90);
  const a = await send('',{scenario:'CAL-03'});
  const b = await decide(a);
  expect(b.plans.map(x=>x.status)).toEqual(['invalid','offered']);
  const diag = async (path:string) => (await app.inject({url:'/diagnostics/sessions/'+a.id+path})).json();
  expect((await diag('/state')).plans).toEqual(b.plans);
  expect((await diag('/calendar')).study).toHaveLength(0);
  const run = await diag('/runs/'+b.runId);
  expect(run.traceId).toMatch(/^[0-9a-f]{32}$/);
  expect(run.entries[0].operation).toBe('confirm');
  expect(run.entries.at(-1).operation).toBe('offer');
  expect(run.entries.some((r:{outcome:string})=>r.outcome==='conflict')).toBe(true);
  expect(run.writes).toBe(0);
  expect(run.user).toBeUndefined();
  const fault = (kind:string)=>send('/'+a.id+'/faults',{kind});
  expect((await fault('old')).messages.at(-1)?.outcome).toBe('stale');
  const repeated = await fault('repeat');
  expect((await diag('/runs/'+repeated.runId)).outcome).toBe('duplicate');
  expect((await diag('/runs/'+repeated.runId)).entries).toEqual([]);
  expect(await diag('/runs/'+b.runId)).toEqual(run);
  await decide(b);
  expect((await fault('duplicate')).calendar.study).toHaveLength(4);
  const reset = await send('/'+a.id+'/reset');
  expect(reset.id).not.toBe(a.id);
  expect(reset.calendar.study).toHaveLength(0);
  expect(reset.plans[0].slots[0].conflict).toBe(true);
  expect((await diag('/state')).error).toBeTruthy();
});

test('Console rejects cross-mode reuse, concurrent confirmation is serialized, diagnostics do not echo raw inputs', async () => {
  const {app,root,send,message,decide} = fixture(true);
  const empty = await send();
  const path = '/diagnostics/sessions/'+empty.id;
  const state = await message(empty,'私有输入 后天 18:00 前准备演示');
  const meta = (await app.inject({url:path+'/runs/'+state.runId})).body;
  expect(meta).not.toContain('私有输入');
  expect((await app.inject({url:path+'/calendar',method:'POST',payload:{}})).statusCode).toBe(404);
  expect((await app.inject({url:root+'/'+empty.id+'/model',method:'PATCH',payload:{model:'pro'}})).statusCode).toBe(400);
  await Promise.all([decide(state),decide(state)]);
  const result = (await app.inject({url:path+'/calendar'})).json();
  expect(result.study).toHaveLength(4);
  const after = (await app.inject({url:path+'/state'})).json();
  expect(after.plans[0].slots.map((t:{eventId:string})=>t.eventId))
    .toEqual(result.study.map((e:{id:string})=>e.id));
});

test('Preferences and clock affect pending proposals at approval, no writes to expired proposals', async () => {
  const {send,decide} = fixture();
  const a = await send('',{scenario:'CAL-01'});
  await send('/'+a.id+'/preferences',{quietHours:{start:'22:00',end:'10:30'},dailyCapMinutes:120,
    bufferMinutes:10,notes:['自定义偏好']},'PATCH');
  const next = await decide(a);
  expect(next.plans).toHaveLength(2);
  expect(next.soft).toEqual(['自定义偏好']);
  expect(next.calendar.study).toHaveLength(0);
  const moved = await send('/'+a.id+'/clock',{change:1440},'PATCH');
  expect(moved.now).toContain('2026-12-16T09:20');
  await send('/'+a.id+'/clock',{change:'expired'},'PATCH');
  const expired = await decide(next);
  expect(expired.status).toBe('invalid');
  expect(expired.calendar.study).toHaveLength(0);
});

test.each(['reject','lost','lost-read'])('REC-02: one-shot fault %s affects the agent, never the underlying diagnostics', async kind=>{
  const {send,decide,message,app} = fixture(true);
  const a = await send('',{scenario:'CAL-01'});
  await send('/'+a.id+'/faults',{kind});
  const result = await decide(a);
  expect(result.fault).toBe('none');
  expect(result.status).toBe(kind==='lost'?'done':kind==='reject'?'failed':'unresolved');
  const actual = (await app.inject({url:'/diagnostics/sessions/'+a.id+'/calendar'})).json();
  expect(actual.study).toHaveLength(kind==='reject'?0:kind==='lost'?4:1);
  if (kind==='lost-read') {
    const checked = await message(a,'查看排期');
    expect(checked.status).toBe('partial');
    expect(checked.calendar.study).toEqual(actual.study);
    expect(checked.messages.at(-1)?.writes).toBe(0);
  }
});
