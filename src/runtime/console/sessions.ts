import {randomUUID, createHash} from 'node:crypto';
import {trace, ROOT_CONTEXT, SpanStatusCode, type Span} from '@opentelemetry/api';
import {openJournal, type Profile} from '../../adapters/console-store.ts';
import {createReviewClock} from '../../control-plane/review-clock.ts';
import {createReplanning} from '../../control-plane/replanning-session.ts';
import {consoleCalendar} from '../../adapters/console-calendar.ts';
import {Scenario} from './scenarios.ts';
import {HardPreferencesSchema, SoftStyleMemorySchema} from '../../core/schemas.ts';
import {consoleModel} from '../../adapters/console-model.ts';
import {interpret} from '../../control-plane/turn-agent.ts';
import type {Usage} from '../../control-plane/model-turn.ts';
import type {TurnInput} from '../../core/turn-intent.ts';
import {instant, nowInDefaultZone} from '../../core/calendar-time.ts';
import type {CalendarChange, Decision, Exchange, ModelMode, SessionState, Summary} from '../../core/console-contracts.ts';
import type {Replay} from '../../core/planning.ts';
import type {PlanningInput, PlanningReply} from '../../core/planning-channel.ts';
import {createPlanningSession} from '../../control-plane/planning-session.ts';
import {startChronoMindHost} from '../host.ts';

export type Settings = {
  env: Record<string, string | undefined>;
  log: (record: Record<string, unknown>) => void;
  dataDir?: string;
  development: boolean;
  diagnostics?: boolean;
  exportTraces?: boolean;
  /** Offline replies for reading chat turns. Tests script them; otherwise every message goes to planning. */
  intents?: (input: TurnInput) => unknown;
};

export class ConsoleError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export async function openSession(profile: Profile, settings: Settings, data: string, save: (p:Profile)=>void) {
  const {id} = profile;
  const scenario = Scenario.optional().parse(profile.scenario);
  const clock = settings.development ? () => profile.clock : Date.now;
  const now = () => nowInDefaultZone(clock());
  const owner = 'console';
  // The per-session queue permits one reply at a time. Only the journal retains history.
  let answer: PlanningReply | undefined;
  let current: {runId: string; entries: Replay[]; span: Span; usage?: Usage} | undefined;
  const cleanup: Array<() => void | Promise<void>> = [];
  const release = async () => {
    const errors: unknown[] = [];
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Console close failed');
  };
  async function initialize() {
    const host = await startChronoMindHost({mode: profile.model === 'mock' ? 'offline' : 'deepseek', port: 0, data}, {
      env: settings.env, now: clock,
      telemetryMode: settings.exportTraces && profile.model !== 'mock' ? 'auto' : 'memory',
      modelOptions: {
        offlineResponse: consoleModel(settings.intents), boundedPlanning: true,
        parentContext: () => current ? trace.setSpan(ROOT_CONTEXT, current.span) : undefined,
      },
    });
    cleanup.push(() => host.close());
    const simulator = consoleCalendar(data, clock);
    cleanup.push(() => simulator.close());
    const journal = openJournal(data);
    cleanup.push(journal.close);
    const model = () => profile.model === 'pro' ? host.strongModel : host.fastModel;
    const session = createPlanningSession({
      ...host, owner, onReplay,
      async respond(reply) { answer = reply; },
      calendar: {...simulator.port, contextToken: () => ({
        tasks: createHash('sha256').update(JSON.stringify(simulator.tasks().map(t => [t.id, t.version]))).digest('hex'),
        soft: createHash('sha256').update(JSON.stringify(host.store.getSoftStyleMemory().notes)).digest('hex'),
      })},
      get fastModel() { return model(); },
    });
    const adjustments = createReplanning(host.store,simulator.agent,clock,input =>
      interpret(host.harness, model(), input, usage => {
        if (current) current.usage = usage;
        settings.log({sessionId: id, runId: current?.runId, operation: 'model', usage});
      }).catch(error => {
        settings.log({sessionId: id, runId: current?.runId, operation: 'interpret_failed',
          type: error instanceof SyntaxError ? 'invalid-json' : error?.name === 'ZodError' ? 'schema' : 'model'});
        throw error;
      }));
    adjustments.keepOverlaps(journal.contains);
    const review = await createReviewClock(host);
    await review.tick();
    // A crash between the durable wake and showing its message is safe to replay.
    for (const message of review.messages()) {
      if (!journal.contains(message.runId)) journal.append(adjustments.review(message));
    }
    return {host, session, journal, simulator, review, adjustments};
  }
  const {host, session, journal, simulator, review, adjustments} = await initialize().catch(async error => {
    await release().catch(() => settings.log({operation:'session_cleanup_failed'}));
    if (/^(Missing DEEPSEEK_API_KEY|DEEPSEEK_(FAST|STRONG)_MODEL=)/.test(String(error?.message))) {
      throw new ConsoleError('无法启动模型，请核对本机模型配置。', 503);
    }
    throw error;
  });
  const {store} = host;
  let replayCount = store.readReplay().length;
  let revision = Date.now();
  // A scheduled task becomes pending when its last active interval ends.
  // Poll the cached boundary, without scanning the whole calendar on each request.
  let nextEnd = Infinity;
  function updates() {
    const ms=clock();
    if (ms>=nextEnd) {
      revision++;
      nextEnd=Infinity;
    }
    return {revision,now:nowInDefaultZone(ms)};
  }
  let closed = false;
  let queue = Promise.resolve();
  function changed() {
    profile.updated = nowInDefaultZone();
    revision++;
    save(profile);
  }
  async function tick() {
    const due = review.nextDue();
    if (due === undefined || due > clock()) return;
    const messages = await review.tick();
    for (const message of messages) journal.append(adjustments.review(message));
    if (messages.length) changed();
  }
  // Poll only the next deadline. Never queue multiple wakeups behind a long model turn.
  let waking = false;
  const timer = settings.development ? undefined : setInterval(() => {
    if (closed || waking || (review.nextDue() ?? Infinity) > clock()) return;
    waking = true;
    void serial(tick).catch(() => settings.log({operation:'review_tick_failed'}))
      .finally(() => { waking = false; });
  }, 500);
  timer?.unref();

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
    return {id, model: profile.model, updated: profile.updated, title: plan?.goal.goal ?? '个人助理', status: plan?.status};
  }

  function edit(input: CalendarChange) {
    const before = new Map(simulator.agenda().events.map(e=>[e.id,e]));
    simulator.change(input);
    changed();
    const events = simulator.agenda().events;
    const event = events.find(e => before.get(e.id)?.start !== e.start || before.get(e.id)?.end !== e.end);
    if (!event) return;
    const overlaps = events.filter(other => other.id !== event.id &&
      instant(other.start) < instant(event.end) && instant(other.end) > instant(event.start));
    if (!overlaps.length) return;
    const names = overlaps.map(e => '「'+e.title+'」').join('、');
    const runId=randomUUID();
    adjustments.noticeOverlap(runId,event.id);
    journal.append({
      runId, kind:'overlap', at:now(), user:'',
      text:'已保存「'+event.title+'」。它与'+names+'时间重叠，需要我帮你调整吗？',
      writes:0, verified:0, elapsedMs:0, outcome:'overlap',
    });
  }

  async function snapshot(): Promise<SessionState> {
    const events = simulator.agenda();
    const {now:stamp}=updates();
    const ms=instant(stamp);
    nextEnd=events.events.reduce((next,e)=>{
      const end=instant(e.end);
      return e.taskId && end>ms ? Math.min(next,end) : next;
    },Infinity);
    const plans = store.listPlans().map(({id, version, goal, deadline, preferences, status, slots}) => ({
      id, version, goal, deadline, preferences, status,
      slots: slots.map(({key: _key, ...slot}) => ({
        ...slot, conflict: status === 'offered' && events.events.some(e =>
          instant(e.start) < instant(slot.end) && instant(e.end) > instant(slot.start)),
      })),
    }));
    return {...summary(), now: stamp, scenario, fault: simulator.fault, messages: journal.messages(), plans, calendar: events,
      revision, adjustments: adjustments.plans(), development: settings.development, tasks: simulator.tasks(), reviewTime:review.time(),
      preferences: store.getHardPreferences(), soft: store.getSoftStyleMemory().notes};
  }

  async function deliver(input: string | Decision, eventId: string) {
    const model = profile.model;
    const at = now();
    const event: PlanningInput = typeof input === 'string'
      ? {eventId, senderId: owner, kind: 'text', text: input}
      : {eventId, senderId: owner, kind: 'decision', decision: input};
    const runId = randomUUID();
    const entries: Replay[] = [];
    const span = host.telemetry.tracer.startSpan('console.' + event.kind, {
      attributes: {'session.id':id, 'chronomind.run_id':runId, 'chronomind.model_mode':model},
    });
    const traceId = span.spanContext().traceId;
    const offset = replayCount;
    current = {runId, entries, span};
    const start = performance.now();
    settings.log({sessionId: id, runId, traceId, operation: event.kind, model});
    try {
      let local:Awaited<ReturnType<typeof adjustments.receive>>;
      if (!journal.seen(eventId)) {
        if (typeof input !== 'string' && adjustments.unresolved()) {
          local={kind:'adjustment',text:'请先核对未决日程，日历未变。'};
        } else if (typeof input==='string') {
          local=await adjustments.receive(input,eventId);
        }
        if (!local) await session.receive(event);
      }
      const reply = answer;
      const plan = store.latestPlan();
      const result: Exchange = {
        runId, at, user: typeof input === 'string' ? input : (input.action === 'confirm' ? '确认' : '拒绝') + '安排 v' + input.version,
        text: reply?.kind === 'proposal' ? reply.reason : reply?.text ?? '',
        proposal: reply?.kind === 'proposal' ? reply.plan.id : undefined, elapsedMs: Math.round(performance.now() - start),
        writes: entries.filter(r => r.operation === 'create').length,
        verified: entries.filter(r => r.operation === 'readback' && r.outcome === 'verified').length,
        model: entries.find(r => r.usage)?.usage?.model ?? current.usage?.model,
        outcome: reply || local ? entries.at(-1)?.operation ?? 'reply' : 'duplicate',
        ...local,
      };
      journal.append(result, {traceId, offset, count:entries.length}, reply || local ? {
        input, eventId, confirmed: typeof input !== 'string' && input.action === 'confirm' && entries.some(e=>e.operation==='confirm'),
      } : undefined);
      if (local) adjustments.delivered(eventId);
      span.setAttributes({
        'chronomind.proposal_id':plan?.id,'chronomind.version':plan?.version,
        'chronomind.writes':result.writes,'chronomind.verified':result.verified,
        'chronomind.outcome':result.outcome,'chronomind.state':plan?.status,
      });
      const failed = result.outcome==='error'||plan?.status==='failed'||plan?.status==='unresolved';
      span.setStatus({code: failed ? SpanStatusCode.ERROR : SpanStatusCode.OK});
      changed();
      settings.log({sessionId: id, runId, traceId, operation: 'complete', status: plan?.status, version: plan?.version,
        proposalId: plan?.id, writes: result.writes, verified: result.verified, elapsedMs: result.elapsedMs, outcome: result.outcome});
      return result;
    } catch (error) {
      span.setStatus({code:SpanStatusCode.ERROR});
      throw error;
    } finally {
      answer = undefined;
      span.end();
      host.telemetry.resetMemorySpans();
      current = undefined;
    }
  }

  return {
    id, profile, summary, snapshot, serial, deliver, agenda: simulator.agenda, calendar:simulator.actual,
    scenario, latest:store.latestPlan, arm:simulator.arm, edit, history:simulator.history,
    saveTask(input: Parameters<typeof simulator.saveTask>[0]) { simulator.saveTask(input); changed(); },
    async reviewTime(time: string|null) { await review.set(time); changed(); await tick(); },
    resolveOverlap(runId:string, choice:'keep'|'adjust') {
      const reply=adjustments.resolveOverlap(runId,choice);
      if (!reply) return;
      // The notice is resolved in the same journal commit that shows the reply.
      if (choice==='adjust') {
        journal.append({runId:'overlap-'+runId,at:now(),user:'',outcome:'adjustment',elapsedMs:0,writes:0,verified:0,...reply});
      } else journal.resolve(runId,reply.overlapReply!.answer);
      adjustments.delivered('overlap:'+runId);
      changed();
    },
    decide(id:string, eventId:string, action:'confirm'|'reject'|'verify'|'close') {
      if (journal.seen(eventId)) return;
      const label={confirm:'确认调整',reject:'保持原计划',verify:'核对日历',close:'已手动检查，结束核对'}[action];
      const started=performance.now();
      const reply=adjustments.decide(id,action);
      journal.append({runId:randomUUID(),at:now(),user:label,outcome:'adjustment',
        elapsedMs:Math.round(performance.now()-started),writes:0,verified:0,...reply},{traceId:'',offset:replayCount,count:0},
        {input:label,eventId});
      changed();
    },
    updates,
    runIds: journal.runIds,
    diagnosticRun(runId: string) {
      const result = journal.getRun(runId);
      if (!result) throw new ConsoleError('执行记录不存在',404);
      const {user:_user,text:_text,...safe} = result.summary;
      return {sessionId:id,...safe,traceId:result.traceId,entries:store.readReplay(result.offset,result.count)};
    },
    async replay(kind: 'repeat'|'old'|'duplicate') {
      const lastEvent = journal.last();
      const lastConfirmation = journal.last(true)?.input;
      if (kind==='repeat' && lastEvent) return deliver(lastEvent.input, lastEvent.eventId);
      if (kind==='duplicate' && lastConfirmation) return deliver(lastConfirmation, randomUUID());
      const old = store.listPlans().find(p=>p.status==='invalid');
      if (kind==='old' && old) return deliver({proposalId:old.id, version:old.version, action:'confirm'},randomUUID());
      throw new ConsoleError('当前会话还没有对应的历史操作');
    },
    async setTime(change: number | string) {
      let value: number;
      try {
        value = typeof change==='number' ? clock() + change*60_000 :
          change==='expired' ? instant(store.latestPlan()?.deadline)+60_000 : instant(change);
        const date = nowInDefaultZone(value);
        if (date < '1900' || date >= '2200') throw new Error();
      } catch {throw new ConsoleError('请检查模拟时间或先创建提案')}
      profile.clock = value;
      changed();
      await tick();
    },
    preferences(patch: object, notes: string[]) {
      const hard = HardPreferencesSchema.parse({...store.getHardPreferences(),...patch});
      const soft = SoftStyleMemorySchema.parse({notes,updatedAt:now()});
      store.saveHardPreferences(hard);
      store.saveSoftStyleMemory(soft);
      changed();
    },
    switchModel(next: ModelMode) {
      if ((next === 'mock') !== (profile.model === 'mock')) throw new ConsoleError('切换离线与真实模型需要新建会话');
      profile.model = next;
      changed();
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await queue;
      await session.idle();
      await release();
    },
  };
}
export type ConsoleSession = Awaited<ReturnType<typeof openSession>>;
