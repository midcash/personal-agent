import {LOCAL_AGENT_CALENDAR_ID, LOCAL_USER_CALENDAR_ID} from '../../adapters/local-calendar.ts';
import {instant} from '../../core/calendar-time.ts';
import type {
  Agenda,
  ConsoleMode,
  Decision,
  Exchange,
  LocalEvent,
  ModelMode,
  SessionState,
  Summary,
} from '../../core/console-contracts.ts';
import type {Plan, Replay} from '../../core/planning.ts';

interface SummaryInput {
  id: string;
  model: ModelMode;
  updated: string;
  mode: ConsoleMode;
  firstUserMessage?: string;
  latestPlan?: Plan;
}

export function projectSummary({id, model, updated, mode, firstUserMessage, latestPlan}: SummaryInput): Summary {
  return {
    id,
    model,
    updated,
    title: latestPlan?.summary ?? firstUserMessage?.slice(0, 32) ?? (mode === 'personal' ? '我的日程' : '新会话'),
    status: latestPlan?.status,
  };
}

export function projectAgenda(events: LocalEvent[], deleted: LocalEvent[]): Agenda {
  const primary = events
    .filter(e => e.source === 'user')
    .map(({id: evId, title, start, end, timeZone, description}) => ({
      id: evId,
      calendarId: LOCAL_USER_CALENDAR_ID,
      title,
      start,
      end,
      timeZone,
      description,
    }));
  const study = events
    .filter(e => e.source === 'agent')
    .map(({id: evId, title, start, end, timeZone}) => ({
      id: evId,
      calendarId: LOCAL_AGENT_CALENDAR_ID,
      title,
      start,
      end,
      timeZone,
    }));
  return {events, deleted, primary, study};
}

type StateInput = Pick<
  SessionState,
  'mode' | 'now' | 'scenario' | 'fault' | 'preferences' | 'soft' | 'modelError' | 'overlaps'
> & {
  summary: Summary;
  agenda: Agenda;
  messages: readonly Exchange[];
  plans: readonly Plan[];
};

export function projectSessionState(input: StateInput): SessionState {
  const {summary, agenda, mode, now, scenario, fault, messages, preferences, soft, modelError, overlaps} = input;
  const plans = input.plans.map(plan => {
    const {id, version, summary, deadline, status, changes} = plan;
    const moved = new Set(changes.flatMap(c => (c.kind === 'update' ? [c.id] : [])));
    return {
      id,
      version,
      summary,
      deadline,
      status,
      changes: changes.map((c, i) => ({
        ...c,
        before: plan.before[i] ?? undefined,
        eventId: plan.eventIds?.[i],
        conflict:
          status === 'offered' &&
          agenda.events.some(
            e => !moved.has(e.id) && instant(e.start) < instant(c.end) && instant(e.end) > instant(c.start),
          ),
      })),
    };
  });
  const base: SessionState = {
    ...summary,
    mode,
    now,
    scenario,
    fault,
    messages: [...messages],
    plans,
    calendar: agenda,
    preferences,
    soft,
  };
  if (modelError) base.modelError = modelError;
  return overlaps ? {...base, overlaps} : base;
}

interface ExchangeInput {
  runId: string;
  input: string | Decision;
  reply: {text: string; proposal?: string} | undefined;
  entries: readonly Replay[];
  elapsedMs: number;
}

export function buildExchange({runId, input, reply, entries, elapsedMs}: ExchangeInput): Exchange {
  return {
    runId,
    user:
      typeof input === 'string'
        ? input
        : {confirm: '确认', reject: '拒绝', verify: '复核', close: '人工结案'}[input.action] +
          '安排 v' +
          input.version,
    text: reply?.text ?? '',
    proposal: reply?.proposal,
    tools: entries.flatMap(e => (e.operation === 'tool' && e.outcome ? [e.outcome] : [])),
    elapsedMs,
    writes: entries.filter(r => r.operation === 'write').length,
    verified: entries.filter(r => r.operation === 'readback' && r.outcome === 'verified').length,
    model: entries.find(r => r.usage)?.usage?.model,
    outcome: reply ? (entries.at(-1)?.operation ?? 'reply') : 'duplicate',
  };
}
