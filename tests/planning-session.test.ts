import fs from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {onTestFinished, test, expect, vi} from 'vitest';
import {fauxAssistantMessage} from '@earendil-works/pi-ai/providers/faux';
import {startChronoMindHost} from '../src/runtime/host.ts';
import {interactionState} from '../src/control-plane/interaction.ts';
import {createPlanningSession} from '../src/control-plane/planning-session.ts';
import {DEFAULT_HARD_PREFERENCES, type CalendarEvent} from '../src/core/schemas.ts';
import type {PlanningInput, PlanningReply} from '../src/core/planning-channel.ts';
import type {CreateStudyEventInput, PlanningCalendar} from '../src/core/ports.ts';
import type {Goal, Plan} from '../src/core/planning.ts';
import {instant, range} from '../src/core/calendar-time.ts';

const now = '2026-12-14T08:00:00+08:00';
const goal: Goal = {kind: 'plan', goal: '演示', day: '明天', time: '18:00', constraints: {}, soft: ['术语表'],
  tasks: [
    {title: '接口入门', minutes: 30, output: '接口术语表', effort: 'deep'},
    {title: '模拟调用', minutes: 30, output: '可运行脚本', effort: 'deep'},
  ]};
const input = '明天 18:00 前准备演示，先看术语表';
const text = (text: string, senderId = 'owner'): PlanningInput => ({kind: 'text', senderId, eventId: randomUUID(), text});
const confirm = (plan: Plan): PlanningInput => ({
  kind: 'decision', senderId: 'owner', eventId: randomUUID(),
  decision: {action: 'confirm', proposalId: plan.id, version: plan.version},
});

async function fixture(responses: unknown[] = []) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-plan-'));
  const file = path.join(data, 'external.json');
  fs.writeFileSync(file, '[]');
  const read = (): CalendarEvent[] => JSON.parse(fs.readFileSync(file, 'utf8'));
  const busy: {start: string; end: string}[] = [];
  const writes: CreateStudyEventInput[] = [];
  const faults = {lost: false, unavailable: false, unrelated: false, newConflict: false, failedAttempt: 0};
  const reads = {primary: 0, study: 0};
  const calendar: PlanningCalendar = {
    studyCalendarId: 'dedicated',
    async listPrimaryBusy(window) {
      reads.primary++;
      range(window.startIso, window.endIso);
      return busy;
    },
    async listStudyEvents(window) {
      reads.study++;
      if (faults.unavailable && writes.length) throw new Error('private network error');
      return read().filter(e => instant(e.end) > instant(window.startIso) && instant(e.start) < instant(window.endIso));
    },
    async createStudyEvent(request) {
      writes.push(request);
      if (writes.length === faults.failedAttempt) throw new Error('lost request before creation');
      const id = randomUUID();
      const event = {...request, calendarId: 'dedicated', id, description: faults.unrelated ? 'other' : request.description};
      fs.writeFileSync(file, JSON.stringify([...read(), event]));
      if (faults.newConflict) busy.push({start: request.end, end: '2026-12-14T13:00:00+08:00'});
      if (faults.lost) throw new Error('lost receipt');
      return {id};
    },
  };
  const replies: PlanningReply[] = [];
  const respond = async (reply: PlanningReply) => { replies.push(reply); };
  const open = (nowFile = now) => startChronoMindHost({data, mode: 'offline', port: 0, nowFile}, {
    telemetryMode: 'memory', modelOptions: {offlineResponse: () => fauxAssistantMessage(JSON.stringify(responses.shift() ?? goal))},
  });
  let host = await open();
  onTestFinished(async () => {
    await host.close();
    fs.rmSync(data, {recursive: true, force: true});
  });
  const connect = () => createPlanningSession({...host, owner: 'owner', calendar, respond});
  let session = connect();
  return {
    get host() { return host; }, busy, writes, faults, read, reads, replies, respond, calendar,
    latest: () => host.store.latestPlan()!,
    send: (input: PlanningInput) => session.receive(input),
    last() {
      const reply = replies.at(-1);
      return reply?.kind === 'text' ? reply.text : undefined;
    },
    async restart(nowFile = now) {
      await host.close();
      host = await open(nowFile);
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
  expect(f.replies).toHaveLength(2);
  expect(f.replies.at(-1)).toStrictEqual({kind: 'proposal', plan, reason: ''});
  expect(plan.slots.map(s => s.output)).toEqual(['接口术语表', '可运行脚本']);
  expect(f.host.counts).toEqual({model: 2});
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

test('GOAL-01 keep the clarification draft until a proposal is available', async () => {
  const f = await fixture([{kind: 'ask', question: '几点截止？'}]);
  await f.send(text('明天准备演示'));
  const goal = () => interactionState(f.host.store).read().goal;
  const draft = goal();
  expect(draft?.messages.map(m => m.user)).toEqual(['明天准备演示']);
  vi.spyOn(f.calendar, 'listPrimaryBusy').mockRejectedValueOnce(new Error('unavailable'));
  await f.send(text('18:00 截止'));
  expect(f.latest()).toBeUndefined();
  expect(goal()).toEqual(draft);
  await f.send(text('18:00 截止'));
  expect(f.latest().status).toBe('offered');
  expect(goal()).toBeNull();
  expect(f.writes).toHaveLength(0);
});

test('CAL-03 REC-03 new primary conflict invalidates old text and button after restart, refusal preserves events', async () => {
  const f = await fixture();
  await f.send(text(input));
  const first = f.latest();
  f.busy.push(first.slots[0]);
  await f.send(confirm(first));
  const second = f.latest();
  expect(second.version).toBe(first.version + 1);
  expect(f.replies.at(-1)).toMatchObject({kind: 'proposal', plan: {id: second.id}, reason: expect.stringContaining('失效')});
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

test('REC-02 a missing event can be closed by its owner after restart without asserting success or retrying', async () => {
  const f = await fixture();
  f.faults.failedAttempt = 1;
  await f.send(text(input));
  const first = f.latest();
  await f.send(confirm(first));
  expect(f.latest().status).toBe('unresolved');
  expect(f.last()).toContain('已核对 ' + first.id);
  await f.restart();
  const close = '已核对 ' + first.id;
  await f.send(text(close, 'stranger'));
  for (const msg of ['已核对', '已核对 0123456789ab', close + ' 吗', '拒绝 ' + first.id, input]) {
    await f.send(text(msg));
    expect(f.latest().status).toBe('unresolved');
  }
  expect(f.host.counts.model).toBe(0);
  const event = text(close);
  await f.send(event);
  expect(f.last()).toMatch(/结案/);
  expect(f.last()).not.toContain('已写入');
  expect(f.latest().status).toBe('closed');
  expect(f.latest().slots.map(s => s.status)).toEqual(['pending', 'waiting']);
  await f.restart();
  await f.send(event);
  await f.send(text(input));
  const second = f.latest();
  expect(second.version).toBe(first.version + 1);
  await f.send(text(close));
  await f.send(confirm(first));
  expect(f.latest()).toEqual(second);
  expect(f.latest().status).toBe('offered');
  expect(f.host.counts.model).toBe(1);
  expect(f.read()).toEqual([]);
  expect(f.writes).toHaveLength(1);
  expect(f.host.store.readReplay().filter(e => e.operation === 'stop' && e.outcome === 'closed')).toHaveLength(1);
});

test('REC-02 manual review with an unavailable calendar preserves a verified earlier event', async () => {
  const f = await fixture();
  f.faults.failedAttempt = 2;
  await f.send(text(input));
  const plan = f.latest();
  await f.send(confirm(plan));
  const before = f.read();
  expect(before).toHaveLength(1);
  f.faults.unavailable = true;
  await f.send(text('已核对 ' + plan.id));
  expect(f.latest().status).toBe('closed');
  expect(f.latest().slots.map(s => s.status)).toEqual(['verified', 'pending']);
  expect(f.read()).toEqual(before);
  expect(f.writes).toHaveLength(2);
});

test('REC-02 an explicit provider rejection stops the batch without blocking a new goal', async () => {
  const f = await fixture();
  f.calendar.createStudyEvent = async request => {
    f.writes.push(request);
    return {rejected: true};
  };
  await f.send(text(input));
  await f.send(confirm(f.latest()));
  expect(f.latest().slots.map(s => s.status)).toEqual(['rejected', 'waiting']);
  expect(f.last()).toMatch(/拒绝/);
  await f.send(text(input));
  expect(f.latest().version).toBe(2);
  expect(f.writes).toHaveLength(1);
  expect(f.read()).toHaveLength(0);
});

test('REC-02 a late matching receipt takes precedence over manual closure', async () => {
  const f = await fixture([{...goal, tasks: [goal.tasks[0]]}]);
  f.faults.lost = f.faults.unavailable = true;
  await f.send(text(input));
  const plan = f.latest();
  await f.send(confirm(plan));
  f.faults.unavailable = false;
  await f.send(text('已核对 ' + plan.id));
  expect(f.latest().status).toBe('done');
  expect(f.latest().slots[0].eventId).toBe(f.read()[0].id);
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
  expect(() => createPlanningSession({...f.host, owner: 'other', calendar: f.calendar, respond: f.respond})).toThrow();
  const calendar = {...f.calendar, studyCalendarId: 'other-calendar'};
  expect(() => createPlanningSession({...f.host, owner: 'owner', calendar, respond: f.respond}))
    .toThrow('Planning identity mismatch');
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
  expect(f.replies.at(-1)).toMatchObject({kind: 'proposal', plan: {preferences: {quietHours: {start: '22:00', end: '11:00'}}}});
  f.host.store.saveHardPreferences({...DEFAULT_HARD_PREFERENCES, dailyCapMinutes: 90});
  await f.send(confirm(first));
  expect(f.latest().slots[0].start).toContain('T11:00');
  expect(f.writes).toHaveLength(0);
});

test.each([
  ['晚上 21 点后不排任务', '21:00', '08:30'],
  ['晚上9点以后别安排', '21:00', '08:30'],
  ['晚上9点后别再安排', '21:00', '08:30'],
  ['晚上9点后禁止再排', '21:00', '08:30'],
  ['晚上12点后不排', '00:00', '08:30'],
  ['凌晨12点后不排', '00:00', '08:30'],
  ['上午 11 点前别排任务', '23:00', '11:00'],
])('PREF-01 honor a one-sided restriction %s and preserve the other boundary', async (rule, start, end) => {
  const quietHours = {start, end};
  const f = await fixture([{...goal, constraints: {quietHours}}]);
  await f.send(text(input + '，' + rule));
  expect(f.latest()?.preferences.quietHours).toEqual(quietHours);
  expect(f.writes).toHaveLength(0);
});

test('PREF-01 a missing evening ban cannot generate a forbidden light task', async () => {
  const f = await fixture([{...goal, day: '今天', time: '22:00', tasks: [{...goal.tasks[0], effort: 'light'}]}]);
  await f.restart('2026-12-15T21:05:00+08:00');
  await f.send(text('今天 22:00 截止，晚上 21 点后不排任务'));
  expect(f.latest()).toBeUndefined();
  expect(f.last()).toContain('请补充');
  expect(f.writes).toHaveLength(0);
});

test.each([90, 300])('PREF-01 validate 1.5 hours against a model cap of %i', async dailyCapMinutes => {
  const f = await fixture([{...goal, constraints: {dailyCapMinutes}, tasks: [...goal.tasks, ...goal.tasks]}]);
  await f.send(text(input + '，每天最多 1.5 小时'));
  if (dailyCapMinutes === 90) {
    expect(f.latest()?.preferences.dailyCapMinutes).toBe(90);
    expect(f.latest().slots[3].start.slice(0, 10)).toBe('2026-12-15');
  } else {
    expect(f.latest()).toBeUndefined();
    expect(f.last()).toContain('请补充');
  }
  expect(f.writes).toHaveLength(0);
});

test.each([
  ['每日上限恢复默认值', {}],
  ['每日上限恢复默认值', {dailyCapMinutes: 120}],
  ['每日上限改回 120 分钟', {}],
  ['每日上限改回 120 分钟', {dailyCapMinutes: 120}],
])('PREF-01 %s resets only the named override with model patch %j', async (message, constraints) => {
  const f = await fixture([{...goal, constraints: {dailyCapMinutes: 60, bufferMinutes: 20}}, {...goal, constraints}]);
  await f.send(text(input + '，每天最多 60 分钟，缓冲 20 分钟'));
  expect(f.latest().preferences.dailyCapMinutes).toBe(60);
  await f.send(text(message));
  expect(f.latest().status).toBe('offered');
  expect(f.latest().preferences).toMatchObject({dailyCapMinutes: 120, bufferMinutes: 20});
  expect(f.latest().goal.constraints).toEqual({bufferMinutes: 20});
  expect(f.writes).toHaveLength(0);
});

test('PREF-01 reset to the stored base, never reset unrelated overrides or persist the patch', async () => {
  const quietHours = {start: '21:00', end: '11:00'};
  const f = await fixture([{...goal, constraints: {quietHours, dailyCapMinutes: 60}}, goal]);
  const base = {...DEFAULT_HARD_PREFERENCES, quietHours: {start: '22:00', end: '09:00'}};
  f.host.store.saveHardPreferences(base);
  await f.send(text(input + '，21:00 到 11:00 勿扰，每日上限 60 分钟'));
  await f.send(text('勿扰时段恢复默认值'));
  expect(f.latest().status).toBe('offered');
  expect(f.latest().preferences).toMatchObject({quietHours: base.quietHours, dailyCapMinutes: 60});
  expect(f.host.store.getHardPreferences()).toEqual(base);
});

test.each([
  ['还是明天 18:00，改一下任务', '18:00', '2026-12-16T18:00'],
  ['只改任务', '18:00', '2026-12-15T18:00'],
  ['明天上午要开会，截止日期不变，只改任务', '18:00', '2026-12-15T18:00'],
  ['只把截止时间改成 17:00，日期不变', '17:00', '2026-12-15T17:00'],
])('GOAL-01 REC-03 after midnight: %s', async (message, time, expected) => {
  const f = await fixture([goal, {...goal, time}]);
  await f.send(text(input));
  await f.restart('2026-12-15T08:00:00+08:00');
  await f.send(text(message));
  expect(f.latest().status).toBe('offered');
  expect(f.latest().deadline.slice(0, 16)).toBe(expected);
  expect(f.writes).toHaveLength(0);
});

test('GOAL-01 do not roll an expired deadline forward without fresh date evidence', async () => {
  const f = await fixture();
  await f.send(text(input));
  await f.restart('2026-12-15T19:00:00+08:00');
  const reads = {...f.reads};
  await f.send(text('只调整任务内容'));
  expect(f.last()).toMatch(/截止日期/);
  expect(f.reads).toEqual(reads);
  await f.send(text('还是明天 18:00'));
  expect(f.latest().deadline.slice(0,16)).toBe('2026-12-16T18:00');
  expect(f.writes).toHaveLength(0);
});

test('GOAL-01 a relative date from the clarification history is anchored to its own turn', async () => {
  const f = await fixture([{kind: 'ask', question: '几点截止？'}, goal]);
  await f.send(text('明天前完成演示'));
  await f.restart('2026-12-15T08:00:00+08:00');
  await f.send(text('18:00 截止'));
  expect(f.latest().deadline.slice(0,16)).toBe('2026-12-15T18:00');
});

test('REC-03 viewing an expired card invalidates it without presenting an actionable button', async () => {
  const f = await fixture();
  await f.send(text(input));
  await f.restart('2026-12-19T08:00:00+08:00');
  await f.send(text('查看排期'));
  expect(f.last()).toContain('已过期');
  expect(f.latest().status).toBe('invalid');
  expect(f.writes).toHaveLength(0);
});

test.each(['2026-12-15T18:00:00+08:00', '2026-12-18T08:00:00+08:00', '2026-12-19T08:00:00+08:00'])(
  'CAL-03 REC-03 expired confirmation at %s stops before any calendar access', async later => {
    const f = await fixture();
    await f.send(text(input));
    const plan = f.latest();
    await f.restart(later);
    const reads = {...f.reads};
    await f.send(confirm(plan));
    expect(f.latest().status).toBe('invalid');
    expect(f.last()).toMatch(/已过期/);
    expect(f.reads).toEqual(reads);
    expect(f.writes).toHaveLength(0);
    await f.send(text('确认 ' + plan.id));
    expect(f.last()).toContain('失效');
    expect(f.reads).toEqual(reads);
  });

test('CAL-03 missed slot with a future deadline generates only a new proposal', async () => {
  const f = await fixture();
  await f.send(text(input));
  const first = f.latest();
  await f.restart('2026-12-14T10:00:00+08:00');
  const before = f.reads.primary;
  await f.send(confirm(first));
  expect(f.latest().version).toBe(first.version + 1);
  expect(f.latest().status).toBe('offered');
  expect(f.reads.primary - before).toBe(1);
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
  const receipt = await f.calendar.createStudyEvent({...slot, idempotencyKey: slot.key, description: 'ChronoMind-' + slot.key});
  if (!('id' in receipt)) throw new Error('Expected fixture creation to succeed');
  await f.restart();
  await f.send(text('查看排期'));
  expect(f.latest().status).toBe('partial');
  expect(f.latest().slots[0].eventId).toBe(receipt.id);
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
    const calendar: PlanningCalendar = {
      studyCalendarId: 'dedicated',
      async listPrimaryBusy() { return []; },
      async listStudyEvents() { return [{id: 'secret-id', title: 'Private event', calendarId: 'dedicated',
        start: '2026-12-14T11:00:00+08:00', end: '2026-12-14T12:00:00+08:00', timeZone: 'Etc/GMT-8'}]; },
      async createStudyEvent() { throw new Error('unexpected write'); },
    };
    await createPlanningSession({...host, respond: async () => {}, calendar, owner: 'owner'}).receive(text(input));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({response_format: {type: 'json_object'}, temperature: 0, max_tokens: 900});
    expect(requests[0].tools ?? []).toEqual([]);
    expect(host.store.latestPlan()?.status).toBe('offered');
    expect(JSON.stringify([requests, host.store.readReplay()])).not.toMatch(/Private event|secret-id|synthetic/);
  } finally {
    await host.close();
  }
});
