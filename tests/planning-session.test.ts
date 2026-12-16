import fs from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {onTestFinished, test, expect} from 'vitest';
import {fauxAssistantMessage} from '@earendil-works/pi-ai/providers/faux';
import {startChronoMindHost} from '../src/runtime/host.ts';
import {createPlanningSession} from '../src/control-plane/planning-session.ts';
import {MockFeishuMessagingAdapter} from '../src/adapters/mocks.ts';
import {DEFAULT_HARD_PREFERENCES, type CalendarEvent} from '../src/core/schemas.ts';
import type {CreateStudyEventInput, FeishuInboundEvent, PlanningCalendar} from '../src/core/ports.ts';
import type {Goal, Plan} from '../src/core/planning.ts';
import {instant} from '../src/core/calendar-time.ts';

const now = '2026-12-14T08:00:00+08:00';
const goal: Goal = {kind: 'plan', goal: '演示', day: '明天', time: '18:00', constraints: {}, soft: ['术语表'],
  tasks: [
    {title: '接口入门', minutes: 30, output: '接口术语表', effort: 'deep'},
    {title: '模拟调用', minutes: 30, output: '可运行脚本', effort: 'deep'},
  ]};
const input = '明天 18:00 前准备演示，先看术语表';
const text = (text: string, senderId = 'owner'): FeishuInboundEvent => (
  {kind: 'text_message', senderId, receivedAt: now, eventId: randomUUID(), text}
);
const confirm = (plan: Plan): FeishuInboundEvent => ({
  kind: 'card_action', senderId: 'owner', receivedAt: now, eventId: randomUUID(),
  action: {actionType: 'confirm', taskId: plan.id, stateVersion: plan.version},
});

async function fixture(responses: unknown[] = []) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-plan-'));
  const file = path.join(data, 'external.json');
  fs.writeFileSync(file, '[]');
  const read = (): CalendarEvent[] => JSON.parse(fs.readFileSync(file, 'utf8'));
  const busy: {start: string; end: string}[] = [];
  const writes: CreateStudyEventInput[] = [];
  const faults = {lost: false, unavailable: false, unrelated: false, newConflict: false};
  const calendar: PlanningCalendar = {
    studyCalendarId: 'dedicated',
    async listPrimaryBusy() { return busy; },
    async listStudyEvents(window) {
      if (faults.unavailable && writes.length) throw new Error('private network error');
      return read().filter(e => instant(e.end) > instant(window.startIso) && instant(e.start) < instant(window.endIso));
    },
    async createStudyEvent(request) {
      writes.push(request);
      const id = randomUUID();
      const event = {...request, calendarId: 'dedicated', id, description: faults.unrelated ? 'other' : request.description};
      fs.writeFileSync(file, JSON.stringify([...read(), event]));
      if (faults.newConflict) busy.push({start: request.end, end: '2026-12-14T13:00:00+08:00'});
      if (faults.lost) throw new Error('lost receipt');
      return {id};
    },
  };
  const messaging = new MockFeishuMessagingAdapter();
  const open = () => startChronoMindHost({data, mode: 'offline', port: 0, nowFile: now}, {
    telemetryMode: 'memory', modelOptions: {offlineResponse: () => fauxAssistantMessage(JSON.stringify(responses.shift() ?? goal))},
  });
  let host = await open();
  onTestFinished(async () => {
    await host.close();
    fs.rmSync(data, {recursive: true, force: true});
  });
  const connect = () => createPlanningSession({...host, owner: 'owner', calendar, messaging});
  let session = connect();
  return {
    get host() { return host; }, busy, writes, faults, read, messaging, calendar,
    latest: () => host.store.latestPlan()!,
    send: (e: FeishuInboundEvent) => session.receive(e),
    last: () => messaging.sent.at(-1)?.text,
    async restart() {
      await host.close();
      host = await open();
      session = connect();
    },
  };
}

test('GOAL-01 PREF-01 CAL-01 REC-01 two real Harness turns, zero writes before targeted approval, one per item after', async () => {
  const f = await fixture([{kind: 'ask', question: '何时截止？'}]);
  await f.send(text('准备演示，先看术语表'));
  expect(f.last()).toContain('何时截止');
  expect(f.latest()).toBeUndefined();
  const inbound = text('明天 18:00');
  await f.send(inbound);
  await f.send(inbound);
  const plan = f.latest();
  const card = f.messaging.sent.at(-1)?.card;
  expect(card?.bodyMarkdown).toContain('接口术语表');
  expect(card?.bodyMarkdown).toContain('可运行脚本');
  expect(f.host.counts).toEqual({model: 2, tool: 0});
  expect(f.host.telemetry.getFinishedSpans()).toHaveLength(2);
  await f.send(text('确认'));
  await f.send(text('确认 ' + plan.id, 'stranger'));
  expect(f.writes).toHaveLength(0);
  const button = confirm(plan);
  await Promise.all([f.send(text('确认 ' + plan.id)), f.send(button), f.send(button)]);
  expect(f.latest().status).toBe('done');
  expect(f.latest().slots.map(s => s.eventId)).toEqual(f.read().map(e => e.id));
  expect(f.writes).toHaveLength(2);
  expect(f.host.counts.model).toBe(2);
  expect(f.host.store.readReplay().filter(e => e.operation === 'readback')).toHaveLength(2);
  expect(JSON.stringify(f.host.store.readReplay())).not.toMatch(/接口入门|准备演示|术语表|owner|dedicated/);
});

test('CAL-03 REC-03 new primary conflict invalidates old text and button after restart, refusal preserves events', async () => {
  const f = await fixture();
  await f.send(text(input));
  const first = f.latest();
  f.busy.push(first.slots[0]);
  await f.send(confirm(first));
  const second = f.latest();
  expect(second.version).toBe(first.version + 1);
  expect(second.slots[0].start).not.toBe(first.slots[0].start);
  await f.restart();
  await f.send(text('确认 ' + first.id));
  await f.send(confirm(first));
  await f.send(text('拒绝 ' + second.id));
  await f.send(confirm(second));
  expect(f.latest().status).toBe('invalid');
  expect(f.writes).toHaveLength(0);
});

test('CAL-03 latest hard preferences require a fresh approval', async () => {
  const f = await fixture();
  await f.send(text(input));
  const first = f.latest();
  f.host.store.saveHardPreferences({...DEFAULT_HARD_PREFERENCES, quietHours: {start: '22:00', end: '11:00'}});
  await f.send(confirm(first));
  expect(f.latest().slots[0].start).toContain('T11:00');
  expect(f.writes).toHaveLength(0);
});

test('REC-02 response lost but unique marker recovered without re-posting', async () => {
  const f = await fixture();
  f.faults.lost = true;
  await f.send(text(input));
  await f.send(confirm(f.latest()));
  expect(f.latest().status).toBe('done');
  expect(f.read()).toHaveLength(2);
  expect(f.writes).toHaveLength(2);
});

test('REC-02 response lost and read unavailable, restart reconciles without auto-completing the batch', async () => {
  const f = await fixture();
  f.faults.lost = f.faults.unavailable = true;
  await f.send(text(input));
  const plan = f.latest();
  await f.send(confirm(plan));
  expect(f.latest().status).toBe('unresolved');
  expect(f.last()).toMatch(/结果未决.*未执行/);
  expect(f.writes).toHaveLength(1);
  await f.restart();
  f.faults.unavailable = false;
  await f.send(confirm(plan));
  expect(f.latest().status).toBe('partial');
  expect(f.latest().slots[0].eventId).toBe(f.read()[0].id);
  expect(f.writes).toHaveLength(1);
});

test('REC-02 a matching time and title cannot prove ownership', async () => {
  const f = await fixture();
  f.faults.lost = f.faults.unrelated = true;
  await f.send(text(input));
  await f.send(confirm(f.latest()));
  expect(f.latest().status).toBe('unresolved');
  expect(f.writes).toHaveLength(1);
});

test('CAL-03 stop between writes when a meeting appears, no rollback', async () => {
  const f = await fixture();
  f.faults.newConflict = true;
  await f.send(text(input));
  await f.send(confirm(f.latest()));
  expect(f.latest().status).toBe('partial');
  expect(f.read()).toHaveLength(1);
});

test('AUTH-01 AUTH-03 reject model authority, other owners and cross-calendar rebind', async () => {
  const f = await fixture([{...goal, action: 'delete'}]);
  await f.send(text(input, 'someone'));
  expect(f.host.counts.model).toBe(0);
  await f.send(text(input));
  expect(f.latest()).toBeUndefined();
  expect(f.writes).toHaveLength(0);
  expect(() => createPlanningSession({...f.host, owner: 'other', calendar: f.calendar, messaging: f.messaging})).toThrow();
});

test.each([
  ['missing hour', '明天前准备演示', goal],
  ['wrong week', '下周五 18:00 前准备演示', {...goal, day: '周五'}],
  ['invented cap', input, {...goal, constraints: {dailyCapMinutes: 240}}],
  ['invented silence', input, {...goal, constraints: {quietHours: {start: '00:00', end: '06:00'}}}],
  ['dropped user quiet hours', input + '，22:00 到 11:00 勿扰', goal],
  ['dropped daily limit', input + '，每日上限 30 分钟', goal],
  ['dropped buffer', input + '，任务间缓冲 45 分钟', goal],
])('GOAL-01 PREF-01 require clarification for %s even when the model returns valid JSON', async (_, message, result) => {
  const f = await fixture([result]);
  await f.send(text(message));
  expect(f.latest()).toBeUndefined();
  expect(f.last()).toContain('请补充');
  expect(f.writes).toHaveLength(0);
});

test('PREF-01 explicit per-goal limits are shown, applied and preserved across unrelated preference changes', async () => {
  const f = await fixture([{...goal, constraints: {quietHours: {start: '22:00', end: '11:00'}}}]);
  await f.send(text(input + '，22:00 到 11:00 勿扰'));
  const first = f.latest();
  expect(first.slots[0].start).toContain('T11:00');
  expect(f.messaging.sent.at(-1)?.card?.bodyMarkdown).toContain('22:00–11:00');
  f.host.store.saveHardPreferences({...DEFAULT_HARD_PREFERENCES, dailyCapMinutes: 90});
  await f.send(confirm(first));
  expect(f.latest().slots[0].start).toContain('T11:00');
  expect(f.writes).toHaveLength(0);
});

test('REC-03 correction invalidates previous proposal before calling the model and old buttons cannot approve', async () => {
  const f = await fixture([goal, {kind: 'ask', question: '什么时候可以开始？'},
    {...goal, constraints: {deepWorkWindows: [{start: '14:00', end: '17:30'}]}}]);
  await f.send(text(input));
  const old = f.latest();
  await f.send(text('我只能下午做'));
  await f.send(confirm(old));
  await f.send(text('14:00 到 17:30 可以做'));
  await f.send(text('确认 ' + old.id));
  expect(f.latest().version).toBe(old.version + 1);
  expect(f.latest().slots[0].start).toContain('T14:00');
  expect(f.writes).toHaveLength(0);
});

test('CAL-03 check the dedicated calendar too and preserve unrelated events', async () => {
  const f = await fixture();
  await f.send(text(input));
  const old = f.latest();
  await f.calendar.createStudyEvent({...old.slots[0], title: 'user event', idempotencyKey: 'external'});
  const before = f.read();
  await f.send(confirm(old));
  expect(f.latest().version).toBe(old.version + 1);
  expect(f.read()).toEqual(before);
  expect(f.latest().slots[0].start).not.toEqual(old.slots[0].start);
});

test('REC-02 restart from persisted in-flight slot, before a response or failure handler ran', async () => {
  const f = await fixture();
  await f.send(text(input));
  const plan = f.latest();
  const slot = plan.slots[0];
  plan.status = 'writing';
  slot.status = 'pending';
  f.host.store.savePlan(plan);
  const {id} = await f.calendar.createStudyEvent({...slot, idempotencyKey: slot.key, description: 'ChronoMind-' + slot.key});
  await f.restart();
  await f.send(text('查看排期'));
  expect(f.latest().status).toBe('partial');
  expect(f.latest().slots[0].eventId).toBe(id);
  expect(f.read()).toHaveLength(1);
  expect(f.last()).toMatch(/已回读.*未执行/);
});

test('planning provider sends bounded JSON requests without calendar tools or raw calendar events', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-request-'));
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const chunk = {id: 'test', object: 'chat.completion.chunk', created: 1, model: 'deepseek-flash',
      choices: [{index: 0, delta: {role: 'assistant', content: JSON.stringify(goal)}, finish_reason: 'stop'}]};
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.close();
    fs.rmSync(data, {recursive: true, force: true});
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error();
  const host = await startChronoMindHost({data, mode: 'deepseek', port: 0, nowFile: now}, {
    telemetryMode: 'memory', modelOptions: {boundedPlanning: true},
    env: {DEEPSEEK_API_KEY: 'synthetic', DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + addr.port},
  });
  try {
    const messaging = new MockFeishuMessagingAdapter();
    const calendar: PlanningCalendar = {
      studyCalendarId: 'dedicated',
      async listPrimaryBusy() { return []; },
      async listStudyEvents() { return [{id: 'secret-id', title: 'Private event', calendarId: 'dedicated',
        start: '2026-12-14T11:00:00+08:00', end: '2026-12-14T12:00:00+08:00', timeZone: 'Etc/GMT-8'}]; },
      async createStudyEvent() { throw new Error('unexpected write'); },
    };
    await createPlanningSession({...host, messaging, calendar, owner: 'owner'}).receive(text(input));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({response_format: {type: 'json_object'}, temperature: 0, max_tokens: 900});
    expect(requests[0].tools ?? []).toEqual([]);
    expect(host.store.latestPlan()?.status).toBe('offered');
    expect(JSON.stringify([requests, host.store.readReplay()])).not.toMatch(/Private event|secret-id|synthetic/);
  } finally {
    await host.close();
  }
});
