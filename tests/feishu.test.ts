import {once} from 'node:events';
import {createServer} from 'node:http';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, expect, onTestFinished, vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {EventDispatcher, LoggerLevel} from '@larksuiteoapi/node-sdk';
import {feishuClient, feishuConfig, feishuReplies, inboundHandlers, openPlanningCalendar} from '../src/adapters/feishu.ts';
import type {Plan} from '../src/core/planning.ts';
import type {PlanningInput} from '../src/core/planning-channel.ts';
import {DEFAULT_HARD_PREFERENCES} from '../src/core/schemas.ts';

const owner = 'ou_owner';
const start = '2026-12-14T09:30:00+08:00';
const end = '2026-12-14T10:00:00+08:00';
const window = {startIso: start, endIso: end};
const task = {title: '接口入门', minutes: 30, output: '接口术语表', effort: 'deep'} as const;
const plan: Plan = {
  id: '123456789abc', version: 2, status: 'offered', deadline: '2026-12-15T18:00:00+08:00',
  goal: {kind: 'plan', goal: '演示', day: '明天', time: '18:00', constraints: {}, soft: ['术语表'], tasks: [task]},
  base: DEFAULT_HARD_PREFERENCES, preferences: {...DEFAULT_HARD_PREFERENCES, quietHours: {start: '22:00', end: '11:00'}},
  slots: [{...task, start: '2026-12-15T11:00:00+08:00', end: '2026-12-15T11:30:00+08:00', key: 'k', status: 'waiting'}],
};

test('denied permissions cannot leak provider diagnostics through SDK logging', async () => {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.endsWith('/tenant_access_token/internal')) {
      res.end(JSON.stringify({code: 0, tenant_access_token: 'test-only', expire: 3600}));
    } else {
      res.writeHead(400).end(JSON.stringify({code: 99991672, msg: 'private-application-url'}));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => { server.close(); });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error();
  const logs = (['info', 'log', 'error', 'warn', 'debug'] as const)
    .map(level => vi.spyOn(console, level).mockImplementation(() => {}));
  try {
    const client = feishuClient({owner, calendarId: 'test', appId: randomUUID(), appSecret: 'synthetic'}, addr.port);
    await expect(openPlanningCalendar(client, owner, 'test')).rejects.toThrow();
    expect(logs.reduce((count, logger) => count + logger.mock.calls.length, 0)).toBe(0);
  } finally {
    logs.forEach(logger => logger.mockRestore());
  }
});

test('SDK speaks to a local provider, guards calendar identity, paginates, maps freebusy and returns created IDs', async () => {
  const requests: {method: string; path: string; query: URLSearchParams; body: Record<string, unknown>}[] = [];
  const events: unknown[] = [];
  let freebusy: unknown = {freebusy_list: [{start_time: start, end_time: end}]};
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    const path = url.pathname.replace('/open-apis', '');
    requests.push({method: req.method!, path, query: url.searchParams, body});
    res.setHeader('Content-Type', 'application/json');
    const ok = (data: unknown) => res.end(JSON.stringify({code: 0, data}));
    if (path === '/auth/v3/tenant_access_token/internal') {
      res.end(JSON.stringify({code: 0, tenant_access_token: 'test-only', expire: 3600}));
    } else if (path === '/calendar/v4/freebusy/list') {
      ok(freebusy);
    } else if (path.endsWith('/calendars/primary')) {
      ok({calendar_id: 'primary', type: 'primary', role: 'owner'});
    } else if (path.endsWith('/calendars/test')) {
      ok({calendar_id: 'test', type: 'shared', role: 'writer'});
    } else if (path.endsWith('/calendars/test/events')) {
      if (req.method === 'POST') {
        if (body.summary === 'denied') {
          res.writeHead(400).end(JSON.stringify({code: 99991672, msg: 'no permission'}));
          return;
        }
        const event = {...body, event_id: 'e'};
        events.push(event);
        ok({event});
      } else if (url.searchParams.get('page_token') === 'next') {
        ok({items: events, has_more: false});
      } else {
        ok({items: [{event_id: 'old', status: 'cancelled'}], has_more: true, page_token: 'next'});
      }
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => { server.close(); });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error();
  const client = feishuClient({owner, calendarId: 'test', appId: randomUUID(), appSecret: 'synthetic'}, addr.port);
  await expect(openPlanningCalendar(client, owner, 'primary')).rejects.toThrow(/shared/);
  const calendar = await openPlanningCalendar(client, owner, 'test');
  expect(await calendar.listPrimaryBusy(window)).toEqual([{start, end}]);
  expect(requests.at(-1)?.body.user_id).toBe(owner);
  // Feishu omits freebusy_list when the requested period is entirely free.
  freebusy = {};
  expect(await calendar.listPrimaryBusy(window)).toEqual([]);
  for (const malformed of [null, [], {freebusy_list: null}, {unexpected: []}]) {
    freebusy = malformed;
    await expect(calendar.listPrimaryBusy(window)).rejects.toThrow();
  }
  expect(await calendar.createStudyEvent({start, end, title: 'demo', idempotencyKey: 'business-key'})).toEqual({id: 'e'});
  expect(requests.at(-1)?.query.get('idempotency_key')).toBe('business-key');
  expect(requests.at(-1)?.body.start_time).toMatchObject({timestamp: String(Date.parse(start) / 1000)});
  expect(await calendar.listStudyEvents(window)).toMatchObject([{id: 'e', title: 'demo', calendarId: 'test'}]);
  expect(requests.at(-1)?.query.get('page_token')).toBe('next');
  expect(requests.filter(r => r.method === 'POST' && r.path.includes('/calendars/')).map(r => r.path))
    .toEqual(['/calendar/v4/calendars/test/events']);
  expect(await calendar.createStudyEvent({start, end, title: 'denied', idempotencyKey: 'denied-key'}))
    .toEqual({rejected: true});
  expect(events).toHaveLength(1);
});

test('planning replies become owner-bound Feishu text and proposal cards with the original button values', async () => {
  const sent: {query: URLSearchParams; body: Record<string, string>}[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname.endsWith('/tenant_access_token/internal')) {
      res.end(JSON.stringify({code: 0, tenant_access_token: 'test-only', expire: 3600}));
      return;
    }
    sent.push({query: url.searchParams, body: JSON.parse(raw)});
    res.end(JSON.stringify({code: 0, data: {message_id: 'm' + sent.length}}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => { server.close(); });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error();
  const reply = feishuReplies(feishuClient({owner, calendarId: 'test', appId: randomUUID(), appSecret: 'synthetic'}, addr.port), owner);
  expect(await reply({kind: 'text', text: '请补充信息。'})).toEqual({messageId: 'm1'});
  expect(await reply({kind: 'proposal', plan, reason: '原提案已失效，请重新确认。'})).toEqual({messageId: 'm2'});
  expect(sent.map(r => [r.query.get('receive_id_type'), r.body.receive_id, r.body.msg_type])).toEqual([
    ['open_id', owner, 'text'], ['open_id', owner, 'interactive'],
  ]);
  expect(new Set(sent.map(r => r.body.uuid)).size).toBe(2);
  expect(JSON.parse(sent[0].body.content)).toEqual({text: '请补充信息。'});
  const card = JSON.parse(sent[1].body.content);
  expect(card.header.title.content).toBe('待确认 · 演示');
  expect(card.elements[0].text.tag).toBe('lark_md');
  expect(card.elements[0].text.content.split('\n')).toEqual([
    '原提案已失效，请重新确认。', '截止 2026-12-15 18:00（UTC+8）', '1. 2026-12-15 11:00–11:30 接口入门 → 接口术语表',
    '勿扰 22:00–11:00，每日上限 120 分钟，缓冲 15 分钟。', '偏好 · 术语表',
    '仅创建以上日程。回复「确认 123456789abc」或「拒绝 123456789abc」，也可直接说明修改意见。',
  ]);
  expect(card.elements[1].actions.map((a: {text: {content: string}; value: unknown}) => [a.text.content, a.value])).toEqual([
    ['确认安排', {actionType: 'confirm', taskId: '123456789abc', stateVersion: 2}],
    ['拒绝', {actionType: 'reject', taskId: '123456789abc', stateVersion: 2}],
  ]);
});

test('only direct owner messages and bound card actions enter the queue, ACK contains no business success', () => {
  const inbox: PlanningInput[] = [];
  const handlers = inboundHandlers(owner, e => { inbox.push(e); });
  const action = {event_id: 'e', operator: {open_id: owner},
    action: {value: {taskId: '123456789abc', stateVersion: 3, actionType: 'confirm'}}};
  const msg = {sender: {sender_type: 'user', sender_id: {open_id: owner}},
    message: {message_type: 'text', chat_type: 'p2p', message_id: 'm', content: '{"text":"hello"}'}};
  handlers['im.message.receive_v1']({...msg, message: {...msg.message, chat_type: 'group'}});
  handlers['card.action.trigger']({...action, operator: {open_id: 'other'}});
  handlers['card.action.trigger']({...action, action: {value: {...action.action.value, actionType: 'delete'}}});
  expect(inbox).toHaveLength(0);
  handlers['im.message.receive_v1'](msg);
  const ack = handlers['card.action.trigger'](action);
  expect(ack).toMatchObject({toast: {type: 'info'}});
  expect(inbox).toEqual([
    {kind: 'text', text: 'hello', senderId: owner, eventId: 'message:m'},
    {kind: 'decision', senderId: owner, eventId: 'card:e', decision: {action: 'confirm', proposalId: '123456789abc', version: 3}},
  ]);
});

test('resident CLI fails closed with missing owner or conflicting calendar settings', () => {
  expect(() => feishuConfig({FEISHU_STUDY_CALENDAR_ID: 'one', FEISHU_CALENDAR_ID: 'two'})).toThrow(/Conflicting/);
  const dir = mkdtempSync(path.join(tmpdir(), 'cm-cli-'));
  onTestFinished(() => rmSync(dir, {recursive: true, force: true}));
  const result = spawnSync(process.execPath, [path.resolve('src/runtime/feishu-server.ts')], {
    cwd: dir, encoding: 'utf8', timeout: 10000, env: {SYSTEMROOT: process.env.SYSTEMROOT, FEISHU_APP_SECRET: 'never-print'},
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('chronomind.feishu.failed');
  expect(result.stderr).not.toContain('never-print');
});

test('SDK dispatches new card callback envelopes with proposal version and owner intact', async () => {
  const inbox: PlanningInput[] = [];
  const dispatcher = new EventDispatcher({loggerLevel: LoggerLevel.fatal})
    .register(inboundHandlers(owner, event => { inbox.push(event); }));
  const payload = {
    schema: '2.0',
    header: {event_type: 'card.action.trigger', event_id: 'click-1'},
    event: {operator: {open_id: owner}, action: {tag: 'button',
      value: {taskId: '123456789abc', stateVersion: 6, actionType: 'confirm'}}},
  };
  const result = await dispatcher.invoke(payload, {needCheck: false});
  expect(result).toMatchObject({toast: {type: 'info'}});
  expect(inbox).toEqual([{kind: 'decision', senderId: owner, eventId: 'card:click-1',
    decision: {action: 'confirm', proposalId: '123456789abc', version: 6}}]);
});
