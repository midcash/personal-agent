import {createHash, randomUUID} from 'node:crypto';
import {ZodError} from 'zod';
import type {Harness, ModelRef} from '@earendil-works/pi-durable';
import {instant, nowInDefaultZone} from '../core/calendar-time.ts';
import {planPreferences, reviewGoal, revisedDeadline, schedule, type Goal, type Plan, type Replay} from '../core/planning.ts';
import type {FeishuCardMessage, FeishuInboundEvent, FeishuMessagingPort, PlanningCalendar} from '../core/ports.ts';
import type {ControlPlaneStore} from '../adapters/sqlite-store.ts';
import {decompose} from './goal-agent.ts';
import {outcomes, reconcile, snapshot, writeApproved} from './calendar-write.ts';

interface Dependencies {
  harness: Harness;
  fastModel: ModelRef;
  store: ControlPlaneStore;
  now: () => number;
  calendar: PlanningCalendar;
  messaging: Pick<FeishuMessagingPort, 'sendText' | 'sendCard'>;
  owner: string;
  onReplay?: (entry: Replay) => void;
}

const expiredReply = '提案已过期，未写入日历。请重新提供目标和未来的截止日期与时间。';

function proposal(plan: Plan, reason: string): FeishuCardMessage {
  const {id, version, preferences: p} = plan;
  const times = (s: string) => s.slice(0, 16).replace('T', ' ');
  return {
    title: '待确认 · ' + plan.goal.goal,
    bodyMarkdown: [
      reason, '截止 ' + times(plan.deadline) + '（UTC+8）',
      ...plan.slots.map((s, i) => (i + 1) + '. ' + times(s.start) + '–' + s.end.slice(11, 16) + ' ' + s.title + ' → ' + s.output),
      '勿扰 ' + p.quietHours.start + '–' + p.quietHours.end + '，每日上限 ' + p.dailyCapMinutes + ' 分钟，缓冲 ' + p.bufferMinutes + ' 分钟。',
      plan.goal.soft.length ? '偏好 · ' + plan.goal.soft.join('、') : '',
      '仅创建以上日程。回复「确认 ' + id + '」或「拒绝 ' + id + '」，也可直接说明修改意见。',
    ].filter(Boolean).join('\n'),
    actions: ['confirm', 'reject'].map(actionType => ({
      actionType, label: actionType === 'confirm' ? '确认安排' : '拒绝', taskId: id, stateVersion: version,
    })),
  };
}

function report(plan: Plan) {
  const statuses = {verified: '已回读', pending: '结果未决', waiting: '未执行', rejected: '日历已拒绝'};
  const details = plan.slots.map(s => s.title + '（' + statuses[s.status] + '）').join('、');
  if (plan.status === 'done') return '已写入日历并逐项核对。' + details;
  if (plan.status === 'closed') return '已按你的核对结果结案，可以提交新目标。' + details + '。未决项未计为成功，不会补写或删除。';
  if (plan.status === 'unresolved') {
    return '已停止写入。' + details + '。请查看日历，核实后回复「已核对 ' + plan.id +
      '」结束本次处理。未核实前可回复「查看排期」重新核对，不会自动补写或删除。';
  }
  if (plan.status === 'failed') return '本次没有创建日程。' + details + '。请检查日历权限和连接后重新规划。';
  return '已停止写入，请核对日历。' + details + '。不会自动补写或删除。';
}

export function createPlanningSession(deps: Dependencies) {
  const {store, calendar, owner, messaging, now} = deps;
  const identity = createHash('sha256').update(JSON.stringify([owner, calendar.studyCalendarId])).digest('hex');
  const bound = store.getMeta('planning_binding');
  if (!owner || !calendar.studyCalendarId || (bound && bound !== identity)) throw new Error('Planning identity mismatch');
  if (!bound) store.setMeta('planning_binding', identity);
  function log(entry: Omit<Replay, 'at' | 'format'>) {
    const record = {...entry, at: nowInDefaultZone(now()), format: 1 as const};
    store.appendReplay(record);
    try {
      deps.onReplay?.(record);
    } catch {
      // The replay is durable. An optional observer must not interrupt delivery.
    }
  }
  const ctx = {store, calendar, now, log};

  async function offer(goal: Goal, deadline: string, reason = ''): Promise<string | FeishuCardMessage> {
    if (instant(deadline) <= now()) return expiredReply;
    const version = (store.latestPlan()?.version ?? 0) + 1;
    const base = store.getHardPreferences();
    const preferences = planPreferences(base, goal);
    const fresh = await snapshot(ctx, deadline, version);
    const slots = schedule(goal, now(), deadline, preferences, fresh, randomUUID);
    if (!slots) {
      log({operation: 'stop', outcome: 'no-slot', deadline, limits: preferences});
      return reason + '近期可用时段不足或任务时长超出限制。请调整任务、期限或作息后再提案。未写入日历。';
    }
    const plan: Plan = {
      version, id: randomUUID().replaceAll('-', '').slice(0, 12), status: 'offered',
      deadline, goal, base, preferences, slots,
      contextToken: calendar.contextToken?.(),
    };
    store.savePlan(plan);
    log({operation: 'offer', version, deadline, limits: preferences, slots: outcomes(plan),
      tasks: goal.tasks.map(({minutes, effort}) => ({minutes, effort}))});
    return proposal(plan, reason);
  }

  async function decide(event: FeishuInboundEvent): Promise<string | FeishuCardMessage> {
    const current = store.latestPlan();
    const text = event.text?.trim() ?? '';
    const closeId = /^已核对\s+([a-f0-9]{12})$/.exec(text)?.[1];
    if (current?.status === 'writing' || current?.status === 'unresolved') {
      const requested = current.status === 'unresolved' && closeId === current.id;
      const result = await reconcile(ctx, current);
      if (requested && result === 'unresolved') {
        // Only release this proposal. Keep each unknown outcome intact for audit.
        current.status = 'closed';
        store.savePlan(current);
        log({operation: 'stop', version: current.version, outcome: 'closed', slots: outcomes(current)});
      }
      return report(current);
    }
    if (text.startsWith('已核对')) return '没有匹配该编号的未决提案，当前安排未变。';
    if (text === '查看排期') {
      if (!current) return '当前没有待确认提案。';
      if (current.status === 'offered' && instant(current.deadline) <= now()) {
        current.status = 'invalid';
        store.savePlan(current);
        log({operation: 'stop', version: current.version, outcome: 'expired'});
        return expiredReply;
      }
      if (current.status === 'offered') return proposal(current, '');
      return current.status === 'invalid' ? '当前没有待确认提案。' : report(current);
    }
    const command = /^(确认|拒绝)\s+([a-f0-9]{12})$/.exec(text);
    const action = event.action ?? (command && {
      actionType: command[1] === '确认' ? 'confirm' : 'reject', taskId: command[2], stateVersion: current?.version,
    });
    if (action) {
      if (!current || current.id !== action.taskId || current.version !== action.stateVersion ||
          current.status !== 'offered' || !['confirm', 'reject'].includes(action.actionType)) {
        log({operation: 'stale', version: current?.version});
        return '此确认已失效或已处理。请回复「查看排期」核对当前状态。';
      }
      if (action.actionType === 'confirm') {
        log({operation: 'confirm', version: current.version});
        const context=calendar.contextToken?.();
        if (current.contextToken?.tasks !== context?.tasks) {
          current.status = 'invalid';
          store.savePlan(current);
          log({operation: 'stale', version: current.version});
          return '任务进度或偏好已变更，此确认已失效。请根据最新情况重新规划。';
        }
        // A style change requires a fresh decision, even if the time slots still fit.
        const styleChanged=current.contextToken?.soft !== context?.soft;
        if (styleChanged) {
          current.status='invalid';
          store.savePlan(current);
          log({operation:'stale', version:current.version});
        }
        const result = styleChanged ? 'conflict' : await writeApproved(ctx, current);
        if (result === 'conflict' || result === 'expired') {
          const updated = store.getHardPreferences();
          const constraints = {...current.goal.constraints};
          for (const field of Object.keys(constraints) as (keyof typeof constraints)[]) {
            if (JSON.stringify(current.base[field]) !== JSON.stringify(updated[field])) delete constraints[field];
          }
          const goal = {...current.goal, constraints};
          return offer(goal, current.deadline, result === 'expired'
            ? '原定开始时间已过，原提案失效，请确认新的时段。'
            : styleChanged ? '偏好已变化，原提案已失效。请核对沿用的任务和新时段，再确认或提出修改。'
            : '原提案已因时间、日历或作息变化失效，请重新确认。');
        }
        return report(current);
      }
    }
    if (!action && /^(好|好的|可以|同意|确认|确定|是|OK|行)[!！。]?$/i.test(text)) {
      return '请使用原提案按钮或回复「确认 提案编号」。未写入日历。';
    }
    const draft: {messages?: {user: string; question: string; at?: number}[]; previous?: Goal; deadline?: string} =
      JSON.parse(store.getMeta('planning_clarification') || '{}');
    const previous = current?.status === 'offered' ? current.goal : draft.previous;
    const priorDeadline = current?.status === 'offered' ? current.deadline : draft.deadline;
    if (current?.status === 'offered') {
      current.status = 'invalid';
      store.savePlan(current);
    }
    if (action || /^(拒绝|不用了|取消|不确认|不同意|算了)[!！。]?$/.test(text)) {
      store.setMeta('planning_clarification', '');
      log({operation: 'reject', version: current?.version});
      return '已取消待确认安排，日历未变。';
    }
    if (!text || text.length > 2000) return '请用简短文字说明目标、截止时间和作息。';
    const clarification = draft.messages ?? [];
    const turn = {user: text, at: now()};
    const started = performance.now();
    const base = store.getHardPreferences();
    const intent = await decompose(deps.harness, deps.fastModel, {
      previous, clarification, text, preferences: previous ? planPreferences(base, previous) : base,
      defaults: base, soft: store.getSoftStyleMemory().notes,
    }, usage => log({operation: 'model', usage, elapsedMs: performance.now() - started}));
    function clarify(question: string) {
      store.setMeta('planning_clarification', JSON.stringify({
        messages: [...clarification, {...turn, question}].slice(-3), previous, deadline: priorDeadline,
      }));
      log({operation: 'clarify'});
      return '请补充信息。' + question;
    }
    if (intent.kind === 'ask') return clarify(intent.question);
    const source = [...clarification.map(turn => turn.user), text].join('\n');
    const reviewed = reviewGoal(intent, source, base, previous);
    if (typeof reviewed === 'string') return clarify(reviewed);
    let deadline: string;
    try {
      deadline = revisedDeadline(reviewed, now(), [...clarification, turn], priorDeadline);
    } catch {
      return clarify('请提供未来的有效截止日期和时刻。');
    }
    const reply = await offer(reviewed, deadline);
    if (typeof reply !== 'string') store.setMeta('planning_clarification', '');
    return reply;
  }

  async function processEvent(event: FeishuInboundEvent) {
    if (event.senderId !== owner || !event.eventId || !store.recordInboundEventOnce(event.eventId)) return;
    let response: string | FeishuCardMessage;
    try {
      response = await decide(event);
    } catch (error) {
      const outcome = error instanceof ZodError ? 'schema-' + error.issues[0].code :
        error instanceof SyntaxError ? 'invalid-json' : 'planning-failed';
      log({operation: 'error', outcome});
      response = '无法完成规划或核对。请查看日历，回复「查看排期」核对，或补充目标、截止时间和作息。';
    }
    const key = randomUUID();
    if (typeof response === 'string') await messaging.sendText(owner, response, key);
    else await messaging.sendCard(owner, response, key);
  }
  // One owner, one host lock and a shared queue for both transports.
  let tail = Promise.resolve();
  return {
    receive(event: FeishuInboundEvent) {
      const result = tail.then(() => processEvent(event));
      tail = result.catch(() => {});
      return result;
    },
    idle: () => tail,
  };
}
