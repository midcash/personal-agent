import type {Harness, ModelRef} from '@earendil-works/pi-durable';
import {z} from 'zod';
import type {ControlPlaneStore} from '../adapters/sqlite-store.ts';
import {CalendarDomainError, type CalendarReader} from '../core/calendar.ts';
import {nowInDefaultZone} from '../core/calendar-time.ts';
import type {Decision} from '../core/console-contracts.ts';
import {ProposalInput, QueryWindow, resolveDate, type Plan, type Replay} from '../core/planning.ts';
import type {HardPreferences} from '../core/schemas.ts';
import type {bindCalendarActions} from './calendar-write.ts';
import {runAgent, type AgentRuntime} from './native-agent.ts';

interface Dependencies {
  store: ControlPlaneStore;
  calendar: CalendarReader;
  createActions: ReturnType<typeof bindCalendarActions>;
  now(): number;
  onReplay(entry: Replay): void;
  onToolStart?(name: string, readsNotes: boolean): ((failure?: string) => void) | undefined;
}
type Runtime = {harness: Harness; agentRuntime: AgentRuntime; model: ModelRef; mode: string};
type SyncedPlans = {conversationId: string; plans: Record<number, Plan['status']>};
const SuspendInput = z.strictObject({suspend: z.literal(true)});
const empty = z.strictObject({});

class ToolInputError extends Error {}

function safeJson(value: object) {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
}

function proposalSummary({version, status, summary, eventIds, changes}: Plan) {
  return {
    version, status, summary, eventIds,
    changes: changes.map(c => ({
      kind: c.kind, title: c.title, start: c.start, end: c.end,
      id: c.kind === 'update' ? c.id : undefined,
    })),
  };
}

function readSyncedPlans(raw?: string): SyncedPlans | undefined {
  if (!raw) return;
  try {
    const synced: SyncedPlans = JSON.parse(raw);
    return synced?.plans ? synced : undefined;
  } catch {
    // A broken cursor can be rebuilt from the plans after a successful turn.
    return undefined;
  }
}

function planCursor(conversationId: string, plans: Plan[]) {
  const cursor: SyncedPlans = {conversationId, plans: Object.fromEntries(plans.map(p => [p.version, p.status]))};
  return JSON.stringify(cursor);
}

// Only validation of the model's own input may return schema details to the model.
function parseInput<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    const issue = error.issues[0];
    throw new ToolInputError('参数错误：' + issue.path.join('.') + ' ' + issue.message);
  }
}

interface TurnDependencies {
  reader: CalendarReader;
  offer(input: z.infer<typeof ProposalInput>): Plan;
  suspend(): Plan | undefined;
  getProfile(): {notes: string[]; limits: HardPreferences | undefined};
  turnTime: number;
  log(entry: Omit<Replay, 'at' | 'format'>): void;
  onToolStart?: Dependencies['onToolStart'];
}

function createTurnTools({reader, offer, suspend, getProfile, turnTime, log, onToolStart}: TurnDependencies) {
  const seen = new Map<string, number>();
  let proposal: string | undefined;

  function invoke(name: string, args: unknown) {
    log({operation: 'tool', outcome: name});
    switch (name) {
      case 'get_time':
        return parseInput(() => resolveDate(args, turnTime));
      case 'get_user_profile':
        parseInput(() => empty.parse(args));
        return getProfile();
      case 'list_events': {
        const {start, end, includeDescriptions} = parseInput(() => QueryWindow.parse(args));
        const events = reader.listEvents({startIso: start, endIso: end});
        if (events.length > 100) throw new ToolInputError('日程过多，请缩小查询窗口。');
        return events.map(({id, title, start, end, locked, version, description}) => {
          seen.set(id, version);
          return {
            id,
            title,
            start,
            end,
            locked,
            version,
            ...(includeDescriptions && description ? {description} : {}),
          };
        });
      }
      case 'submit_calendar_proposal': {
        if (proposal) throw new ToolInputError('本轮已提交草案。');
        if (SuspendInput.safeParse(args).success) {
          const suspended = suspend();
          if (!suspended) {
            throw new ToolInputError('当前没有待确认草案可暂停；已写入日程不会被此操作撤回。');
          }
          return {
            suspended: true,
            version: suspended.version,
            summary: suspended.summary,
            pendingProposal: null,
            message: '已暂停该待确认草案；当前已无待确认草案，先前已确认写入的日程不受影响。',
          };
        }
        const draft = parseInput(() => ProposalInput.parse(args));
        for (const c of draft.changes) {
          if (c.kind === 'update' && seen.get(c.id) !== c.expectedVersion) {
            throw new ToolInputError('请先查询目标日程，使用本轮读取的 id 和 version。');
          }
        }
        // A valid revision supersedes the old approval even if calendar checks later fail.
        suspend();
        const plan = offer(draft);
        proposal = plan.id;
        return {status: 'offered', version: plan.version, message: '尚未写入，请用户在卡片确认。'};
      }
      default:
        throw new ToolInputError('未知工具');
    }
  }

  return {
    get proposal() {
      return proposal;
    },
    execute(name: string, args: unknown) {
      const notes = name === 'list_events' && typeof args === 'object' && args !== null &&
        'includeDescriptions' in args && args.includeDescriptions === true;
      let finish: ReturnType<NonNullable<Dependencies['onToolStart']>>;
      try {
        finish = onToolStart?.(name, notes);
      } catch { /* Observers must not change tool behavior. */ }
      let failure: string | undefined;
      try {
        return invoke(name, args);
      } catch (error) {
        failure = error instanceof CalendarDomainError ? error.code :
          error instanceof ToolInputError ? 'invalid_input' : 'internal';
        if (error instanceof CalendarDomainError || error instanceof ToolInputError) throw error;
        throw new Error('工具暂时不可用。', {cause: error});
      } finally {
        try {
          finish?.(failure);
        } catch { /* A completed operation must never be retried due to telemetry. */ }
      }
    },
  };
}

// Console serializes delivery, model changes, decisions and manual edits on the same session queue.
export function createPlanningSession({store, calendar, createActions, now, onReplay, onToolStart}: Dependencies) {
  function log(data: Omit<Replay, 'format' | 'at'>) {
    const entry: Replay = {format: 1, at: nowInDefaultZone(now()), ...data};
    store.appendReplay(entry);
    try {
      onReplay(entry);
    } catch {
      /* Optional telemetry cannot interrupt a committed transition. */
    }
  }
  const actions = createActions({store, now, log});
  actions.recover();

  async function receive(input: string | Decision, eventId: string, runtime?: Runtime) {
    if (!store.recordInboundEventOnce(eventId)) return;
    if (typeof input !== 'string') return {text: actions.decide(input)};
    if (!runtime) throw new Error('会话模型不可用');
    const current = store.latestPlan();
    if (current?.status === 'unresolved' || current?.status === 'writing') {
      return {text: '请先核对上一份草案的写入结果。'};
    }
    const key = 'conversation.' + runtime.mode;
    const syncKey = 'syncedPlans.' + runtime.mode;
    const turnTime = now();
    const tools = createTurnTools({
      reader: calendar,
      offer: actions.offer,
      suspend: actions.suspend,
      getProfile: () => ({notes: store.getSoftStyleMemory().notes, limits: store.getHardPreferences()}),
      turnTime,
      log,
      onToolStart,
    });

    function buildCalendarState() {
      const plans = store.listPlans();
      const plan = plans.at(-1);
      const latest = plan && {
        ...proposalSummary(plan),
        deadline: plan.deadline,
        taskCount: plan.taskCount,
        minutesEach: plan.minutesEach,
      };
      // Only the editable draft needs the full changes so a revision can preserve its notes.
      return safeJson({
        at: nowInDefaultZone(turnTime),
        latest,
        pendingProposal: plan?.status === 'offered' ? {...latest, changes: plan.changes} : null,
        recentProposals: plans.slice(-10).map(proposalSummary),
      });
    }

    // Never send persistence errors, receipts or the previous model transcript into the provider.
    try {
      const initialPlans = store.listPlans();
      let conversationId = store.getMeta(key);
      const synced = readSyncedPlans(store.getMeta(syncKey));
      const updates = conversationId && synced?.conversationId === conversationId
        ? initialPlans.filter(p => p.status !== 'offered' && synced.plans[p.version] !== p.status).map(proposalSummary)
        : [];
      const text = await runAgent({
        ...runtime,
        text: updates.length || input.startsWith('[系统状态同步]')
          ? `[系统状态同步] ${safeJson({updates})}\n[用户消息]\n${input}` : input,
        conversationId,
        onConversationId(id) {
          // Bind the pre-tool baseline even if the first reply fails after creating a draft.
          if (synced?.conversationId !== id) store.setMeta(syncKey, planCursor(id, initialPlans));
          store.setMeta(key, id);
          conversationId = id;
        },
        context: buildCalendarState,
        onUsage: usage => log({operation: 'model', usage}),
        execute: tools.execute,
      });
      // Include this turn's tool actions. Failed turns must leave unseen decisions pending.
      if (conversationId) store.setMeta(syncKey, planCursor(conversationId, store.listPlans()));
      const {proposal} = tools;
      log({
        operation: proposal ? 'offer' : 'reply',
        version: proposal ? store.latestPlan()?.version : undefined,
        outcome: 'complete',
      });
      return {text, proposal};
    } catch {
      log({operation: 'error', outcome: 'turn-failed'});
      const {proposal} = tools;
      return {
        text: proposal ? '已生成待确认草案，模型未完成回复。' : '本轮未完成，未写入日历。请重试或检查模型配置。',
        proposal,
      };
    }
  }
  return {receive};
}
