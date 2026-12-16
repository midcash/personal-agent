import {once} from 'node:events';
import {createServer} from 'node:http';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, expect, onTestFinished, vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {EventDispatcher, LoggerLevel} from '@larksuiteoapi/node-sdk';
import {feishuClient, feishuReplies, inboundHandlers, openPlanningCalendar} from '../src/adapters/feishu.ts';
import type {FeishuInboundEvent} from '../src/core/ports.ts';
import {feishuConfig} from '../src/core/env.ts';

const owner = 'ou_owner';
const start = '2026-12-14T09:30:00+08:00';
const end = '2026-12-14T10:00:00+08:00';
const window = {startIso: start, endIso: end};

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
    } else if (path === '/im/v1/messages') {
      ok({message_id: 'm'});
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
  const replies = feishuReplies(client, owner);
  await expect(replies.sendText('other', 'no', 'k')).rejects.toThrow();
  await replies.sendCard(owner, {title: 'offer', bodyMarkdown: 'test',
    actions: [{label: '确认', taskId: '123456789abc', actionType: 'confirm', stateVersion: 2}]}, randomUUID());
  const content = JSON.parse(String(requests.at(-1)?.body.content));
  expect(content.elements[0].text).toEqual({tag: 'lark_md', content: 'test'});
  expect(content.elements[1].actions[0].value).toEqual({taskId: '123456789abc', actionType: 'confirm', stateVersion: 2});
  expect(requests.filter(r => r.method === 'POST' && r.path.includes('/calendars/')).map(r => r.path))
    .toEqual(['/calendar/v4/calendars/test/events']);
  expect(await calendar.createStudyEvent({start, end, title: 'denied', idempotencyKey: 'denied-key'}))
    .toEqual({rejected: true});
  expect(events).toHaveLength(1);
});

test('only direct owner messages and bound card actions enter the queue, ACK contains no business success', () => {
  const inbox: FeishuInboundEvent[] = [];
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
  expect(inbox).toMatchObject([{text: 'hello', eventId: 'message:m'}, {eventId: 'card:e', action: action.action.value}]);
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
  const inbox: FeishuInboundEvent[] = [];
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
  expect(inbox).toMatchObject([{senderId: owner, eventId: 'card:click-1', action: payload.event.action.value}]);
});
