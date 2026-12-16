import {randomUUID} from 'node:crypto';
import {trace, ROOT_CONTEXT, SpanStatusCode, type Span} from '@opentelemetry/api';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MockFeishuMessagingAdapter} from '../../adapters/mocks.ts';
import {consoleCalendar} from '../../adapters/console-calendar.ts';
import {initialTime, type Scenario} from './scenarios.ts';
import type {z} from 'zod';
import {HardPreferencesSchema, SoftStyleMemorySchema} from '../../core/schemas.ts';
import {planningFixture} from '../../adapters/console-model.ts';
import {instant, nowInDefaultZone} from '../../core/calendar-time.ts';
import type {Agenda, Decision, Exchange, ModelMode, SessionState, Summary} from '../../core/console-contracts.ts';
import type {Replay} from '../../core/planning.ts';
import type {FeishuInboundEvent} from '../../core/ports.ts';
import {createPlanningSession} from '../../control-plane/planning-session.ts';
import {startChronoMindHost, type ChronoMindHost} from '../host.ts';

export type Settings = {
  env: Record<string, string | undefined>;
  log: (record: Record<string, unknown>) => void;
  diagnostics?: boolean;
  exportTraces?: boolean;
};

export class ConsoleError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export async function openSession(model: ModelMode, settings: Settings, scenario?: z.infer<typeof Scenario>) {
  const id = randomUUID();
  const owner = 'console';
  const simulator = consoleCalendar();
  const messaging = new MockFeishuMessagingAdapter();
  const clock = {ms: scenario ? instant(initialTime) : Date.now()};
  let replayCount = 0;
  // One active delivery per host. Explicit parentage also works across Harness callbacks.
  let current: {runId: string; entries: Replay[]; span: Span} | undefined;
  const data = await mkdtemp(join(tmpdir(), 'cm-console-'));
  let started: ChronoMindHost | undefined;
  let session: ReturnType<typeof createPlanningSession>;
  async function release() {
    try {
      await started?.close();
    } finally {
      await rm(data, {recursive: true, force: true});
    }
  }
  try {
    started = await startChronoMindHost({mode: model === 'mock' ? 'offline' : 'deepseek', port: 0, data}, {
      env: settings.env, now: () => clock.ms,
      telemetryMode: settings.exportTraces && model !== 'mock' ? 'auto' : 'memory',
      modelOptions: {
        offlineResponse: planningFixture, boundedPlanning: true,
        parentContext: () => current ? trace.setSpan(ROOT_CONTEXT, current.span) : undefined,
      },
    });
    const {fastModel, strongModel} = started;
    session = createPlanningSession({
      ...started, owner, calendar: simulator.port, messaging, onReplay,
      get fastModel() { return model === 'pro' ? strongModel : fastModel; },
    });
  } catch (error) {
    await release().catch(cleanup => settings.log({operation: 'session_cleanup_failed', error: String(cleanup)}));
    const message = error instanceof Error ? error.message : String(error);
    settings.log({operation: 'session_start_failed', error: message});
    if (/^(Missing DEEPSEEK_API_KEY|DEEPSEEK_(FAST|STRONG)_MODEL=)/.test(message)) {
      throw new ConsoleError('无法启动模型，请核对本机模型配置。', 503);
    }
    throw error;
  }

  const host = started;
  const {store} = host;
  const now = () => nowInDefaultZone(clock.ms);
  const calendar = simulator.actual;
  let lastEvent: {input: string | Decision; eventId: string} | undefined;
  let lastConfirmation: Decision | undefined;
  const messages: Exchange[] = [];
  // The SQLite replay is the source of truth. Retain only indexes and summary references.
  const runs = new Map<string, {summary: Exchange; offset: number; count: number; traceId: string}>();
  let updated = nowInDefaultZone();
  let closed = false;
  let queue = Promise.resolve();

  function serial<T>(fn: () => Promise<T> | T) {
    const task = queue.then(() => {
      if (closed) throw new ConsoleError('会话已关闭', 410);
      return fn();
    });
    queue = task.then(() => {}, () => {});
    return task;
  }

  function onReplay(entry: Replay) {
    current?.entries.push(entry);
    replayCount++;
    current?.span.addEvent('planning.' + entry.operation, {
      version: entry.version, item: entry.item, outcome: entry.outcome, elapsed_ms: entry.elapsedMs,
    });
    settings.log({sessionId: id, runId: current?.runId, operation: entry.operation,
      version: entry.version, item: entry.item, outcome: entry.outcome, elapsedMs: entry.elapsedMs, usage: entry.usage});
  }

  function summary(): Summary {
    const plan = store.latestPlan();
    return {id, model, updated, title: plan?.goal.goal ?? messages[0]?.user.slice(0, 32) ?? '新会话', status: plan?.status};
  }

  async function agenda(): Promise<Agenda> {
    const window = {startIso: '1900-01-01T00:00:00+08:00', endIso: '2200-01-01T00:00:00+08:00'};
    const primary = await calendar.listPrimaryEvents(window);
    const study = await calendar.listStudyEvents(window);
    return {primary, study: study.map(({id, calendarId, title, start, end, timeZone}) =>
      ({id, calendarId, title, start, end, timeZone}))};
  }

  async function snapshot(): Promise<SessionState> {
    const events = await agenda();
    const plans = store.listPlans().map(({id, version, goal, deadline, preferences, status, slots}) => ({
      id, version, goal, deadline, preferences, status,
      slots: slots.map(({key: _key, ...slot}) => ({
        ...slot, conflict: status === 'offered' && events.primary.some(e =>
          instant(e.start) < instant(slot.end) && instant(e.end) > instant(slot.start)),
      })),
    }));
    return {...summary(), now: now(), scenario, fault: simulator.fault, messages: [...messages], plans, calendar: events,
      preferences: store.getHardPreferences(), soft: store.getSoftStyleMemory().notes};
  }

  async function deliver(input: string | Decision, eventId: string) {
    const meta = {eventId, receivedAt: now(), senderId: owner};
    const event: FeishuInboundEvent = typeof input === 'string'
      ? {...meta, kind: 'text_message', text: input}
      : {...meta, kind: 'card_action', action: {
          actionType: input.action, taskId: input.proposalId, stateVersion: input.version,
        }};
    const runId = randomUUID();
    const entries: Replay[] = [];
    const span = host.telemetry.tracer.startSpan('console.' + event.kind, {
      attributes: {'session.id':id, 'chronomind.run_id':runId, 'chronomind.model_mode':model},
    });
    const traceId = span.spanContext().traceId;
    const offset = replayCount;
    current = {runId, entries, span};
    const before = messaging.sent.length;
    const start = performance.now();
    settings.log({sessionId: id, runId, traceId, operation: event.kind, model});
    try {
      await session.receive(event);
      const reply = messaging.sent[before];
      const plan = store.latestPlan();
      const result: Exchange = {
        runId, user: typeof input === 'string' ? input : (input.action === 'confirm' ? '确认' : '拒绝') + '安排 v' + input.version,
        text: reply?.text ?? (reply?.card ? reply.card.bodyMarkdown.split('\n')[0] : ''),
        proposal: reply?.card?.actions?.[0]?.taskId, elapsedMs: Math.round(performance.now() - start),
        writes: entries.filter(r => r.operation === 'create').length,
        verified: entries.filter(r => r.operation === 'readback' && r.outcome === 'verified').length,
        model: entries.find(r => r.usage)?.usage?.model,
        outcome: reply ? entries.at(-1)?.operation ?? 'reply' : 'duplicate',
      };
      if (reply) {
        messages.push(result);
        lastEvent = {input,eventId};
        if (typeof input !== 'string' && input.action === 'confirm' && entries.some(e=>e.operation==='confirm')) {
          lastConfirmation = input;
        }
      }
      runs.set(runId, {summary: result, traceId, offset, count: entries.length});
      span.setAttributes({
        'chronomind.proposal_id':plan?.id,'chronomind.version':plan?.version,
        'chronomind.writes':result.writes,'chronomind.verified':result.verified,
        'chronomind.outcome':result.outcome,'chronomind.state':plan?.status,
      });
      const failed = result.outcome==='error'||plan?.status==='failed'||plan?.status==='unresolved';
      span.setStatus({code: failed ? SpanStatusCode.ERROR : SpanStatusCode.OK});
      updated = nowInDefaultZone();
      settings.log({sessionId: id, runId, traceId, operation: 'complete', status: plan?.status, version: plan?.version,
        proposalId: plan?.id, writes: result.writes, verified: result.verified, elapsedMs: result.elapsedMs, outcome: result.outcome});
      return result;
    } catch (error) {
      span.setStatus({code:SpanStatusCode.ERROR});
      throw error;
    } finally {
      span.end();
      host.telemetry.resetMemorySpans();
      current = undefined;
    }
  }

  return {
    id, summary, snapshot, serial, deliver, agenda, calendar, scenario, latest:store.latestPlan, arm:simulator.arm,
    runIds: () => [...runs.keys()],
    diagnosticRun(runId: string) {
      const result = runs.get(runId);
      if (!result) throw new ConsoleError('执行记录不存在',404);
      const {user:_user,text:_text,...safe} = result.summary;
      return {sessionId:id,...safe,traceId:result.traceId,entries:store.readReplay(result.offset,result.count)};
    },
    async replay(kind: 'repeat'|'old'|'duplicate') {
      if (kind==='repeat' && lastEvent) return deliver(lastEvent.input, lastEvent.eventId);
      if (kind==='duplicate' && lastConfirmation) return deliver(lastConfirmation, randomUUID());
      const old = store.listPlans().find(p=>p.status==='invalid');
      if (kind==='old' && old) return deliver({proposalId:old.id, version:old.version, action:'confirm'},randomUUID());
      throw new ConsoleError('当前会话还没有对应的历史操作');
    },
    setTime(change: number | string) {
      let value: number;
      try {
        value = typeof change==='number' ? clock.ms + change*60_000 :
          change==='expired' ? instant(store.latestPlan()?.deadline)+60_000 : instant(change);
        const date = nowInDefaultZone(value);
        if (date < '1900' || date >= '2200') throw new Error();
      } catch {throw new ConsoleError('请检查模拟时间或先创建提案')}
      clock.ms = value;
    },
    preferences(patch: object, notes: string[]) {
      const hard = HardPreferencesSchema.parse({...store.getHardPreferences(),...patch});
      const soft = SoftStyleMemorySchema.parse({notes,updatedAt:now()});
      store.saveHardPreferences(hard);
      store.saveSoftStyleMemory(soft);
    },
    switchModel(next: ModelMode) {
      if ((next === 'mock') !== (model === 'mock')) throw new ConsoleError('切换离线与真实模型需要新建会话');
      model = next;
    },
    async close() {
      closed = true;
      await queue;
      await session.idle();
      await release();
    },
  };
}
export type ConsoleSession = Awaited<ReturnType<typeof openSession>>;
