import type {Harness, ModelRef} from '@earendil-works/pi-durable';
import {z} from 'zod';
import type {ControlPlaneStore} from '../adapters/sqlite-store.ts';
import {CalendarDomainError, type AgentCalendarPort} from '../core/calendar.ts';
import {nowInDefaultZone} from '../core/calendar-time.ts';
import type {Decision} from '../core/console-contracts.ts';
import {ProposalInput, QueryWindow, resolveDate, type Replay} from '../core/planning.ts';
import {calendarActions} from './calendar-write.ts';
import {runAgent, type AgentRuntime} from './native-agent.ts';

interface Dependencies {
  store: ControlPlaneStore;
  calendar: AgentCalendarPort;
  now(): number;
  onReplay(entry: Replay): void;
  onToolStart?(name: string, readsNotes: boolean): ((failure?: string) => void) | undefined;
}
type Runtime = {harness: Harness; agentRuntime: AgentRuntime; model: ModelRef; mode: string};
const suspend = z.strictObject({suspend: z.literal(true)});
const empty = z.strictObject({});

class ToolInputError extends Error {}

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

// Console serializes delivery, model changes, decisions and manual edits on the same session queue.
export function createPlanningSession({store, calendar, now, onReplay, onToolStart}: Dependencies) {
  function log(data: Omit<Replay, 'format' | 'at'>) {
    const entry: Replay = {format: 1, at: nowInDefaultZone(now()), ...data};
    store.appendReplay(entry);
    try {
      onReplay(entry);
    } catch {
      /* Optional telemetry cannot interrupt a committed transition. */
    }
  }
  const actions = calendarActions({store, calendar, now, log});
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
    const seen = new Map<string, number>();
    const turnTime = now();
    let proposal: string | undefined;

    function execute(name: string, args: unknown) {
      log({operation: 'tool', outcome: name});
      switch (name) {
        case 'get_time':
          return parseInput(() => resolveDate(args, turnTime));
        case 'get_user_profile':
          parseInput(() => empty.parse(args));
          return {notes: store.getSoftStyleMemory().notes, limits: store.getHardPreferences()};
        case 'list_events': {
          const {start, end, includeDescriptions} = parseInput(() => QueryWindow.parse(args));
          const events = calendar.listEvents({startIso: start, endIso: end});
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
          actions.suspend();
          if (suspend.safeParse(args).success) return {suspended: true};
          const draft = parseInput(() => ProposalInput.parse(args));
          for (const c of draft.changes) {
            if (c.kind === 'update' && seen.get(c.id) !== c.expectedVersion) {
              throw new ToolInputError('请先查询目标日程，使用本轮读取的 id 和 version。');
            }
          }
          const plan = actions.offer(draft);
          proposal = plan.id;
          return {status: 'offered', version: plan.version, message: '尚未写入，请用户在卡片确认。'};
        }
        default:
          throw new ToolInputError('未知工具');
      }
    }

    // Never send persistence errors, receipts or the previous model transcript into the provider.
    try {
      const text = await runAgent({
        ...runtime,
        text: input,
        conversationId: store.getMeta(key),
        onConversationId: id => store.setMeta(key, id),
        context: JSON.stringify({
          at: nowInDefaultZone(turnTime),
          latest: current && {
            summary: current.summary,
            version: current.version,
            status: current.status,
            changes: current.changes,
            deadline: current.deadline,
            taskCount: current.taskCount,
            minutesEach: current.minutesEach,
            eventIds: current.eventIds,
          },
        }),
        onUsage: usage => log({operation: 'model', usage}),
        execute(name, args) {
          const notes = name === 'list_events' && typeof args === 'object' && args !== null &&
            'includeDescriptions' in args && args.includeDescriptions === true;
          let finish: ReturnType<NonNullable<Dependencies['onToolStart']>>;
          try {
            finish = onToolStart?.(name, notes);
          } catch { /* Observers must not change tool behavior. */ }
          let failure: string | undefined;
          try {
            return execute(name, args);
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
      });
      log({
        operation: proposal ? 'offer' : 'reply',
        version: proposal ? store.latestPlan()?.version : undefined,
        outcome: 'complete',
      });
      return {text, proposal};
    } catch {
      log({operation: 'error', outcome: 'turn-failed'});
      return {
        text: proposal ? '已生成待确认草案，模型未完成回复。' : '本轮未完成，未写入日历。请重试或检查模型配置。',
        proposal,
      };
    }
  }
  return {receive};
}
