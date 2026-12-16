import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MockFeishuCalendarAdapter, MockFeishuMessagingAdapter} from '../../adapters/mocks.ts';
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
};

export class ConsoleError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export async function openSession(model: ModelMode, settings: Settings) {
  const data = await mkdtemp(join(tmpdir(), 'cm-console-'));
  const clock = {ms: Date.now()};
  let host: ChronoMindHost;
  try {
    host = await startChronoMindHost({mode: model === 'mock' ? 'offline' : 'deepseek', port: 0, data}, {
      env: settings.env, now: () => clock.ms, telemetryMode: 'memory',
      modelOptions: {offlineResponse: planningFixture, boundedPlanning: true},
    });
  } catch {
    await rm(data, {recursive: true, force: true});
    throw new ConsoleError('无法启动模型，请核对本机模型配置。', 503);
  }

  const id = randomUUID();
  const owner = 'console';
  const {store} = host;
  const now = () => nowInDefaultZone(clock.ms);
  const calendar = new MockFeishuCalendarAdapter();
  const messaging = new MockFeishuMessagingAdapter();
  const messages: Exchange[] = [];
  const runs = new Map<string, {summary: Exchange; entries: Replay[]}>();
  let current: {runId: string; entries: Replay[]} | undefined;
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

  const session = createPlanningSession({
    ...host, owner, calendar, messaging,
    get fastModel() { return model === 'pro' ? host.strongModel : host.fastModel; },
    onReplay(entry) {
      current?.entries.push(entry);
      settings.log({sessionId: id, runId: current?.runId, operation: entry.operation,
        version: entry.version, item: entry.item, outcome: entry.outcome, elapsedMs: entry.elapsedMs, usage: entry.usage});
    },
  });

  function summary(): Summary {
    const plan = store.latestPlan();
    return {id, model, updated, title: plan?.goal.goal ?? messages[0]?.user.slice(0, 32) ?? '新会话', status: plan?.status};
  }

  async function agenda(): Promise<Agenda> {
    const window = {startIso: '1900-01-01T00:00:00Z', endIso: '2200-01-01T00:00:00Z'};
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
    return {...summary(), now: now(), messages: [...messages], plans, calendar: events,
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
    current = {runId, entries};
    const before = messaging.sent.length;
    const start = performance.now();
    settings.log({sessionId: id, runId, operation: event.kind, model});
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
      if (reply) messages.push(result);
      runs.set(runId, {summary: result, entries});
      updated = nowInDefaultZone();
      settings.log({sessionId: id, runId, operation: 'complete', status: plan?.status, version: plan?.version,
        proposalId: plan?.id, writes: result.writes, verified: result.verified, elapsedMs: result.elapsedMs, outcome: result.outcome});
      return result;
    } finally {
      current = undefined;
    }
  }

  return {
    id, summary, snapshot, serial, deliver, agenda, runs, calendar,
    switchModel(next: ModelMode) {
      if ((next === 'mock') !== (model === 'mock')) throw new ConsoleError('切换离线与真实模型需要新建会话');
      model = next;
    },
    async close() {
      closed = true;
      await queue;
      await session.idle();
      await host.close();
      await rm(data, {recursive: true, force: true});
    },
  };
}
export type ConsoleSession = Awaited<ReturnType<typeof openSession>>;
