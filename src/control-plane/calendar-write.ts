import {createHash, randomUUID} from 'node:crypto';
import type {ControlPlaneStore} from '../adapters/sqlite-store.ts';
import {
  assertBatchFits,
  CalendarDomainError,
  type AgentCalendarPorts,
  type CalendarBatch,
  type CalendarChange,
  type CalendarCommitter,
  type CalendarReader,
  type CalendarReconciler,
  type LocalCalendarEvent,
} from '../core/calendar.ts';
import {addDays, DEFAULT_TIME_ZONE, instant, nowInDefaultZone} from '../core/calendar-time.ts';
import type {Decision} from '../core/console-contracts.ts';
import {ProposalInput, type Plan, type Replay} from '../core/planning.ts';
import type {HardPreferences} from '../core/schemas.ts';

type Dependencies = {
  store: ControlPlaneStore;
  now(): number;
  log(entry: Omit<Replay, 'at' | 'format'>): void;
};

// Bind the exact card to its revision before rendering. Mutable lifecycle fields are excluded.
function reviewHash({id, version, summary, deadline, taskCount, minutesEach, before, changes, hard}: Plan) {
  return createHash('sha256')
    .update(JSON.stringify({id, version, summary, deadline, taskCount, minutesEach, before, changes, hard}))
    .digest('hex');
}

// Only users with an explicitly saved legacy profile have mandatory scheduling windows.
function checkSavedLimits(hard: HardPreferences, changes: CalendarChange[], events: LocalCalendarEvent[]) {
  const targets = new Set(changes.flatMap(c => (c.kind === 'update' ? [c.id] : [])));
  const intervals = events.filter(e => !targets.has(e.id) && !e.deletedAt);
  const windows = [...hard.deepWorkWindows, ...hard.lightWindows];
  const contains = (hhmm: string, {start, end}: HardPreferences['quietHours']) =>
    start < end ? start <= hhmm && hhmm < end : start <= hhmm || hhmm < end;
  const buffer = hard.bufferMinutes * 60000;
  const totals = new Map<string, number>();
  for (const e of intervals.filter(e => e.source === 'agent')) {
    const date = nowInDefaultZone(instant(e.start)).slice(0, 10);
    totals.set(date, (totals.get(date) ?? 0) + (instant(e.end) - instant(e.start)) / 60000);
  }
  const busy = intervals.map(e => [instant(e.start), instant(e.end)]);
  for (const c of changes) {
    const a = instant(c.start),
      b = instant(c.end);
    const date = nowInDefaultZone(a).slice(0, 10);
    const minutes = (b - a) / 60000;
    const total = (totals.get(date) ?? 0) + minutes;
    if (
      hard.timeZone !== DEFAULT_TIME_ZONE ||
      minutes < hard.slotMinMinutes ||
      minutes > hard.slotMaxMinutes ||
      total > hard.dailyCapMinutes ||
      busy.some(([x, y]) => x < b + buffer && y > a - buffer)
    ) {
      throw new CalendarDomainError('rejected', '不符合已保存的时长、时区或缓冲限制');
    }
    for (let ms = a; ms < b; ms += 60000) {
      const hhmm = nowInDefaultZone(ms).slice(11, 16);
      if (contains(hhmm, hard.quietHours) || !windows.some(w => contains(hhmm, w))) {
        throw new CalendarDomainError('rejected', '不符合已保存的可用时段');
      }
    }
    totals.set(date, total);
    busy.push([a, b]);
  }
}

function checkChanges(
  reader: CalendarReader,
  now: () => number,
  changes: CalendarChange[],
  hard: HardPreferences | undefined,
) {
  const events = new Map<string, LocalCalendarEvent>();
  const before = changes.map(c => {
    const date = nowInDefaultZone(instant(c.start)).slice(0, 10);
    const window = hard
      ? {
          startIso: addDays(date, -1) + 'T00:00:00+08:00',
          endIso: addDays(date, 2) + 'T00:00:00+08:00',
        }
      : {startIso: c.start, endIso: c.end};
    for (const event of reader.listEvents(window)) events.set(event.id, event);
    const original = c.kind === 'update' ? reader.getEvent(c.id) : undefined;
    if (original) events.set(original.id, original);
    return original ?? null;
  });
  const snapshot = [...events.values()];
  assertBatchFits(changes, snapshot, now());
  if (hard) checkSavedLimits(hard, changes, snapshot);
  return before;
}

function transition(store: ControlPlaneStore, plan: Plan, status: Plan['status']) {
  plan.status = status;
  store.savePlan(plan);
}

function suspendPlan(store: ControlPlaneStore): Plan | undefined {
  const plan = store.latestPlan();
  if (plan?.status !== 'offered') return undefined;
  transition(store, plan, 'suspended');
  return plan;
}

function offerPlan({store, now, log}: Dependencies, reader: CalendarReader, input: unknown): Plan {
  const prior = store.latestPlan();
  if (prior?.status === 'writing' || prior?.status === 'unresolved')
    throw new CalendarDomainError('rejected', '请先核对未决结果');
  const draft = ProposalInput.parse(input);
  const hard = store.getHardPreferences();
  const before = checkChanges(reader, now, draft.changes, hard);
  const plan: Plan = {
    ...draft,
    hard,
    before,
    version: (prior?.version ?? 0) + 1,
    id: randomUUID(),
    status: 'offered',
  };
  log({operation: 'calendar-check', version: plan.version, outcome: 'valid'});
  plan.reviewHash = reviewHash(plan);
  if (prior?.status === 'offered' || prior?.status === 'suspended') transition(store, prior, 'invalid');
  store.savePlan(plan);
  return plan;
}

function batch(plan: Plan): CalendarBatch {
  if (!plan.approval) throw new Error('缺少审批凭证');
  return {approval: plan.approval, idempotencyKey: plan.id + ':' + plan.version, changes: plan.changes};
}

// This path never calls applyBatch, including after a process crash or a lost receipt.
function verifyPlan({store, log}: Dependencies, reconciler: CalendarReconciler, plan: Plan) {
  if (plan.legacy) return '旧提案的写入结果无法自动核对，请手动核实日历后结案。';
  let actual: LocalCalendarEvent[] | undefined;
  try {
    actual = reconciler.readBatch(batch(plan))?.events;
  } catch {
    /* keep the durable intent unresolved */
  }
  const ok =
    actual &&
    actual.length === plan.changes.length &&
    actual.every((event, i) => {
      const op = plan.changes[i];
      const prior = plan.before[i];
      return (
        !event.locked &&
        !event.deletedAt &&
        event.title === op.title &&
        event.description === (op.description ?? prior?.description) &&
        instant(event.start) === instant(op.start) &&
        instant(event.end) === instant(op.end) &&
        (op.kind === 'update'
          ? event.id === op.id && event.version === op.expectedVersion + 1 && event.source === prior?.source
          : event.source === 'agent' && event.version === 1)
      );
    });
  if (!actual || !ok) {
    transition(store, plan, 'unresolved');
    log({operation: 'readback', outcome: 'unresolved'});
    return '写入结果未决。请核对日历，不会自动补写。';
  }
  plan.eventIds = actual.map(e => e.id);
  transition(store, plan, 'done');
  actual.forEach((_, item) => log({operation: 'readback', item, outcome: 'verified'}));
  log({operation: 'done', version: plan.version});
  return '已写入日历并逐项核对，共 ' + actual.length + ' 项。';
}

function recoverPendingPlan(deps: Dependencies, reconciler: CalendarReconciler) {
  const plan = deps.store.latestPlan();
  if (plan && (plan.status === 'writing' || plan.status === 'unresolved')) verifyPlan(deps, reconciler, plan);
  return plan?.status;
}

function decidePlan(
  deps: Dependencies,
  reconciler: CalendarReconciler,
  {proposalId, version, action}: Decision,
  confirm: (plan: Plan) => string,
): string {
  const {store, log} = deps;
  const plan = store.latestPlan();
  const stale = () => {
    log({operation: 'stale'});
    return '此操作已失效或已处理，请查看最新草案。';
  };
  if (!plan || plan.id !== proposalId || plan.version !== version) return stale();
  if (plan.status === 'unresolved' && (action === 'verify' || action === 'close')) {
    const result = verifyPlan(deps, reconciler, plan);
    if (action === 'close' && plan.status === 'unresolved') {
      if (plan.legacy) store.setMeta('legacy.closed.' + plan.id, String(plan.version));
      else transition(store, plan, 'closed');
      log({operation: 'stop', outcome: 'closed'});
      return '已人工结案，未决结果不计为成功，不会补写。';
    }
    return result;
  }
  if (action === 'reject' && (plan.status === 'offered' || plan.status === 'suspended')) {
    transition(store, plan, 'rejected');
    log({operation: 'reject', version});
    return '已拒绝，日历未变。';
  }
  if (action !== 'confirm' || plan.status !== 'offered') return stale();
  return confirm(plan);
}

function confirmPlan(
  deps: Dependencies,
  reader: CalendarReader,
  committer: CalendarCommitter,
  reconciler: CalendarReconciler,
  plan: Plan,
): string {
  const {store, now, log} = deps;
  const {version} = plan;
  log({operation: 'confirm', version});
  const invalidate = () => {
    transition(store, plan, 'invalid');
    log({operation: 'stop', outcome: 'conflict', version});
    return '日历、时间或约束已变化，草案失效。未写入，请重新规划。';
  };
  try {
    const hard = store.getHardPreferences();
    if (plan.reviewHash !== reviewHash(plan) || JSON.stringify(plan.hard) !== JSON.stringify(hard))
      return invalidate();
    const {summary, deadline, taskCount, minutesEach, changes} = plan;
    ProposalInput.parse({summary, deadline, taskCount, minutesEach, changes});
    checkChanges(reader, now, plan.changes, hard);
  } catch {
    return invalidate();
  }
  plan.approval = {approvalId: randomUUID(), confirmedAt: nowInDefaultZone(now())};
  transition(store, plan, 'writing');
  try {
    committer.applyBatch(batch(plan));
  } catch (error) {
    if (error instanceof CalendarDomainError) {
      if (error.code !== 'rejected') return invalidate();
      transition(store, plan, 'failed');
      log({operation: 'stop', outcome: 'rejected'});
      return '日历拒绝了本次写入，请重新规划。';
    }
    // Transport failure: the commit may have succeeded. Only a bound receipt can prove it.
  }
  plan.changes.forEach((_, item) => log({operation: 'write', item}));
  return verifyPlan(deps, reconciler, plan);
}

export function bindCalendarActions({reader, committer, reconciler}: AgentCalendarPorts) {
  return (deps: Dependencies) => ({
    offer: (input: unknown) => offerPlan(deps, reader, input),
    suspend: () => suspendPlan(deps.store),
    recover: () => recoverPendingPlan(deps, reconciler),
    decide: (decision: Decision) =>
      decidePlan(deps, reconciler, decision, plan => confirmPlan(deps, reader, committer, reconciler, plan)),
  });
}
