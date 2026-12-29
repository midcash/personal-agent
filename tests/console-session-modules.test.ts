import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {trace} from '@opentelemetry/api';
import {expect, onTestFinished, test, vi} from 'vitest';
import {openConsoleStore} from '../src/adapters/console-store.ts';
import {createTelemetry} from '../src/adapters/telemetry.ts';
import type {LocalEvent} from '../src/core/console-contracts.ts';
import type {Plan, Replay} from '../src/core/planning.ts';
import {createSessionObservability} from '../src/runtime/console/session-observability.ts';
import {buildExchange, projectAgenda, projectSessionState, projectSummary} from '../src/runtime/console/session-view.ts';
import {openSession, type ConsoleSession, type Settings} from '../src/runtime/console/sessions.ts';

function fixture(log: Settings['log'], telemetry?: Settings['telemetry']) {
  const dataDir = mkdtempSync(join(tmpdir(), 'console-session-'));
  const consoleStore = openConsoleStore(':memory:');
  let session: ConsoleSession | undefined;
  onTestFinished(async () => {
    await session?.close();
    consoleStore.close();
    rmSync(dataDir, {recursive: true, force: true});
  });
  return async () => {
    const id = session?.id;
    await session?.close();
    session = await openSession({
      id, dataDir, consoleStore, mode: 'dev', model: 'mock', clockMs: Date.parse('2026-12-15T09:20:00+08:00'),
      settings: {env: {}, log, telemetry},
    });
    return session;
  };
}

async function offer(session: ConsoleSession) {
  await session.deliver('明天下午安排一小时阅读', 'request');
  const plan = session.latest();
  if (plan?.status !== 'offered') throw new Error('Expected a reading proposal');
  return {action: 'confirm', proposalId: plan.id, version: plan.version} as const;
}

test('console sessions expose event lookup without access to the underlying calendar', async () => {
  const session = await fixture(() => {})();
  expect(session).not.toHaveProperty('calendar');
  const {event} = session.createEvent({
    title: '手工日程', start: '2026-12-16T10:00:00+08:00', end: '2026-12-16T11:00:00+08:00',
  });
  expect(session.getEvent(event.id)).toEqual(event);
});

test('restart recovery after lost-read stays outside the next run diagnostic slice', async () => {
  const recovery: unknown[] = [];
  const open = fixture(entry => {
    if (!entry.runId) recovery.push(entry.operation);
  });
  const first = await open();
  const decision = await offer(first);
  first.arm('lost-read');
  await first.deliver(decision, 'confirm');
  expect(first.latest()?.status).toBe('unresolved');

  const restarted = await open();
  expect(restarted.latest()?.status).toBe('done');
  expect(recovery).toContain('readback');
  const next = await restarted.deliver(decision, 'again');
  expect(restarted.diagnosticRun(next.runId).entries).toMatchObject([{operation: 'stale'}]);
});

test('throwing replay logs preserve write and verification counts and later diagnostics', async () => {
  const failures: string[] = [];
  const open = fixture(({operation}) => {
    if (operation === 'write' || operation === 'readback') {
      failures.push(operation);
      throw new Error('log unavailable');
    }
  });
  const session = await open();
  const decision = await offer(session);
  const result = await session.deliver(decision, 'confirm');
  expect(failures).toEqual(['write', 'readback']);
  expect(result).toMatchObject({writes: 1, verified: 1, outcome: 'done'});
  expect(session.diagnosticRun(result.runId).entries.map(e => e.operation)).toEqual([
    'confirm', 'write', 'readback', 'done',
  ]);
  const next = await session.deliver(decision, 'again');
  expect(session.diagnosticRun(next.runId).entries).toMatchObject([{operation: 'stale'}]);
  const duplicate = await session.deliver(decision, 'again');
  expect(duplicate.outcome).toBe('duplicate');
  expect(session.diagnosticRun(duplicate.runId).entries).toEqual([]);
  expect(session.snapshot().messages.map(m => m.runId)).not.toContain(duplicate.runId);
});

test('a failing start log closes the turn span and propagates the original error', async () => {
  const telemetry = memoryTelemetry();
  const error = new Error('start log unavailable');
  const open = fixture(({operation}) => {
    if (operation === 'text') throw error;
  }, telemetry);
  const session = await open();
  await expect(session.deliver('明天忙吗？', 'request')).rejects.toBe(error);
  expect(telemetry.getFinishedSpans().map(span => span.name)).toContain('invoke_agent chronomind');
});

function memoryTelemetry() {
  const telemetry = createTelemetry({mode: 'memory'});
  onTestFinished(() => telemetry.shutdown());
  return telemetry;
}

test('model and tool parents follow each turn and only private telemetry is cleared', () => {
  const shared = memoryTelemetry();
  const owned = memoryTelemetry();
  const {beginTurn, currentParentContext, onToolStart} = createSessionObservability({
    sessionId: 's', initialReplayCount: 0, log: () => {}, sharedTelemetry: shared,
  });
  expect(currentParentContext()).toBeUndefined();
  const first = beginTurn({runId: 'one', kind: 'text', model: 'mock', host: {telemetry: shared}});
  const parent = trace.getSpan(currentParentContext()!)!.spanContext();
  expect(parent.traceId).toBe(first.traceId);
  onToolStart(shared.tracer, 'get_time', false)?.();
  first.end();
  expect(currentParentContext()).toBeUndefined();
  const [tool, agent] = shared.getFinishedSpans();
  expect(tool.parentSpanContext?.spanId).toBe(parent.spanId);
  expect(agent.spanContext().spanId).toBe(parent.spanId);

  const reset = vi.spyOn(owned, 'resetMemorySpans');
  const second = beginTurn({runId: 'two', kind: 'decision', model: 'mock', host: {telemetry: owned}});
  const next = trace.getSpan(currentParentContext()!)!.spanContext();
  expect(next.traceId).toBe(second.traceId);
  expect(next.spanId).not.toBe(parent.spanId);
  second.end();
  expect(reset).toHaveBeenCalledOnce();
  expect(owned.getFinishedSpans()).toEqual([]);
  expect(currentParentContext()).toBeUndefined();
});

test('start and cleanup failures both clear the active parent', () => {
  const telemetry = memoryTelemetry();
  const log = vi.fn().mockImplementationOnce(() => { throw new Error('start failed'); });
  const {beginTurn, currentParentContext} = createSessionObservability({sessionId: 's', initialReplayCount: 0, log});
  const input = {kind: 'text', model: 'mock', host: {telemetry}} as const;
  expect(() => beginTurn({...input, runId: 'one'})).toThrow('start failed');
  expect(currentParentContext()).toBeUndefined();
  const turn = beginTurn({...input, runId: 'two'});
  vi.spyOn(telemetry, 'resetMemorySpans').mockImplementationOnce(() => { throw new Error('reset failed'); });
  expect(() => turn.end()).toThrow('reset failed');
  expect(currentParentContext()).toBeUndefined();

  const third = beginTurn({...input, runId: 'three'});
  const span = trace.getSpan(currentParentContext()!)!;
  vi.spyOn(span, 'end').mockImplementationOnce(() => { throw new Error('end failed'); });
  expect(() => third.end()).toThrow('end failed');
  expect(currentParentContext()).toBeUndefined();
  span.end();
});

const at = '2026-12-15T09:20:00+08:00';

test('span event failure cannot undo replay accounting', () => {
  const telemetry = memoryTelemetry();
  const {beginTurn, currentParentContext, onReplay} = createSessionObservability({
    sessionId: 's', initialReplayCount: 7, log: () => {},
  });
  const turn = beginTurn({kind: 'decision', model: 'mock', host: {telemetry}, runId: 'one'});
  const span = trace.getSpan(currentParentContext()!)!;
  vi.spyOn(span, 'addEvent').mockImplementationOnce(() => { throw new Error('event failed'); });
  const entry: Replay = {format: 1, at, operation: 'write'};
  expect(() => onReplay(entry)).toThrow('event failed');
  expect(turn.entries).toEqual([entry]);
  turn.end();
  const next = beginTurn({kind: 'decision', model: 'mock', runId: 'two'});
  expect(next.offset).toBe(8);
  next.end();
});

test('offered changes ignore all moved events and touching intervals, preserving empty overlaps', () => {
  const time = (hour: number) => '2026-12-16T' + hour + ':00:00+08:00';
  const event = (id: string, hour: number): LocalEvent => ({
    id, title: id, start: time(hour), end: time(hour + 1), timeZone: 'Asia/Shanghai',
    source: 'user', locked: false, version: 1, createdAt: at, updatedAt: at,
  });
  const moving = event('moving', 10);
  const fixed = event('fixed', 12);
  const plan: Plan = {
    id: 'p', version: 1, summary: '调整', status: 'offered', before: [moving, null, null, null],
    changes: [
      {kind: 'update', id: moving.id, expectedVersion: 1, title: '移动', start: time(13), end: time(14)},
      {kind: 'create', title: '原时段', start: time(10), end: time(11)},
      {kind: 'create', title: '相邻', start: time(11), end: time(12)},
      {kind: 'create', title: '冲突', start: '2026-12-16T04:00:00Z', end: '2026-12-16T05:00:00Z'},
    ],
  };
  const summary = projectSummary({id: 's', model: 'mock', updated: at, mode: 'dev', latestPlan: plan});
  const state = projectSessionState({
    summary, agenda: projectAgenda([moving, fixed], []), mode: 'dev', now: at, fault: 'none',
    messages: [], plans: [plan, {...plan, status: 'done'}], soft: [], overlaps: [],
  });
  expect(state.title).toBe(plan.summary);
  expect(state.overlaps).toEqual([]);
  expect(state.plans[0].changes.map(c => c.conflict)).toEqual([false, false, false, true]);
  expect(state.plans[1].changes.every(c => !c.conflict)).toBe(true);
});

test('exchange uses supplied duration and counts only verified readbacks', () => {
  const entries: Replay[] = [
    {at, format: 1, operation: 'model', usage: {model: 'fixture', input: 1, output: 2}},
    {at, format: 1, operation: 'tool', outcome: 'get_time'},
    {at, format: 1, operation: 'write'},
    {at, format: 1, operation: 'readback', outcome: 'unresolved'},
    {at, format: 1, operation: 'readback', outcome: 'verified'},
    {at, format: 1, operation: 'done'},
  ];
  expect(buildExchange({
    runId: 'r', input: {action: 'confirm', proposalId: 'p', version: 2}, reply: {text: '完成'}, entries, elapsedMs: 42,
  })).toEqual({
    runId: 'r', user: '确认安排 v2', text: '完成', tools: ['get_time'], model: 'fixture',
    writes: 1, verified: 1, elapsedMs: 42, outcome: 'done',
  });
});
