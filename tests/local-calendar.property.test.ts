import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, test} from 'vitest';
import fc from 'fast-check';
import {consoleCalendar} from '../src/adapters/console-calendar.ts';
import {CalendarError} from '../src/core/calendar-port.ts';
import {DEFAULT_HARD_PREFERENCES, type HardPreferences} from '../src/core/schemas.ts';
import type {
  Adjustment, CalendarChange, ChangeItem, Fault, LocalEvent, LocalTask, ParallelFit, TaskChange,
} from '../src/core/console-contracts.ts';
import {pbtParams} from './pbt-config.ts';

// A model of the owner's calendar and the agent's narrower view of it (CAL-*, TASK-*, AUTH-*, REC-*).
// Each command predicts the outcome from the documented rules, then compares the whole visible state.

const MINUTE = 60_000;
const DAY = 86_400_000;
const ZONE = 8 * 3_600_000;
const iso = (ms: number) => new Date(ms + ZONE).toISOString().replace('Z', '+08:00');
const localDay = (ms: number) => Date.parse(new Date(ms + ZONE).toISOString().slice(0, 10) + 'T00:00:00Z') - ZONE;
const BASE = Date.parse('2026-12-18T00:00:00+08:00');
const START = BASE + 7 * 60 * MINUTE;
// Two days of 15-minute steps from 06:00 to 22:45.
const gridStart = (i: number) => BASE + Math.floor(i / 68) * DAY + (360 + (i % 68) * 15) * MINUTE;
const WIDE = {startIso: iso(BASE - DAY), endIso: iso(BASE + 5 * DAY)};
const FULL_DAY = [{start: '00:00', end: '12:00'}, {start: '12:00', end: '00:00'}];
const prefsWith = (bufferMinutes: number): HardPreferences => ({
  ...DEFAULT_HARD_PREFERENCES, deepWorkWindows: FULL_DAY, lightWindows: [], quietHours: {start: '00:00', end: '00:01'},
  dailyCapMinutes: 240, slotMinMinutes: 15, slotMaxMinutes: 120, bufferMinutes,
});

type Task = Omit<LocalTask, 'pending'>;
type Sut = {cal: ReturnType<typeof consoleCalendar>; dir: string; clock: {ms: number}};
type Sent = {label: string; agent: boolean; send: (s: Sut) => Promise<unknown>; result: unknown; conflict: (s: Sut) => Promise<unknown>};
type Model = {
  clock: {ms: number};
  events: Map<string, LocalEvent[]>;
  tasks: Map<string, Task>;
  sent: Sent[];
  adjustments: Map<string, {id: string; version: number}[]>;
  fault: Fault;
  blockRead: boolean;
  seq: number;
};

// CAL-06 as documented, independent of the code under test: a seated passenger may listen or read,
// a walker may only listen to light material, and nothing else runs in parallel.
const admits = (fit: ParallelFit | undefined, effort: ChangeItem['effort']) => !!fit &&
  (fit.host === 'seated' ? fit.activity !== 'other' : fit.host === 'walking' && fit.activity === 'listening' && effort === 'light');

const publicOf = ({description: _hidden, ...event}: LocalEvent): LocalEvent => event;
const byId = <T extends {id: string}>(list: readonly T[]) => [...list].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const latest = (m: Model, id: string) => m.events.get(id)!.at(-1)!;
const currentEvents = (m: Model) => [...m.events.keys()].map(id => latest(m, id));
const activeEvents = (m: Model) => currentEvents(m).filter(e => !e.deleted);
const span = (e: {start: string; end: string}) => [Date.parse(e.start), Date.parse(e.end)] as const;
const key = (m: Model) => 'r' + m.seq++;

function pending(m: Model, task: Task) {
  return task.progress !== 'done' && !activeEvents(m).some(e => e.taskId === task.id && Date.parse(e.end) > m.clock.ms);
}

/** The owner's view, the agent port and every recorded revision must match the model exactly. */
async function verify(m: Model, s: Sut) {
  if (m.blockRead) {
    await expect(s.cal.port.listStudyEvents(WIDE)).rejects.toThrow('read failure');
    m.blockRead = false;
  }
  const agenda = s.cal.agenda();
  const current = currentEvents(m);
  expect(byId(agenda.events)).toEqual(byId(current.filter(e => !e.deleted).map(publicOf)));
  expect(byId(agenda.deleted)).toEqual(byId(current.filter(e => e.deleted).map(publicOf)));
  expect(byId(agenda.primary)).toEqual(byId(agenda.events.filter(e => e.source === 'user')));
  expect(byId(agenda.study)).toEqual(byId(agenda.events.filter(e => e.source === 'agent')));
  expect(byId(s.cal.tasks())).toEqual(byId([...m.tasks.values()].map(task => ({...task, pending: pending(m, task)}))));
  for (const [id, versions] of m.events) expect(s.cal.history(id)).toEqual(versions.map(publicOf));
  const active = current.filter(e => !e.deleted);
  expect(byId(await s.cal.port.listStudyEvents(WIDE))).toEqual(byId(active.filter(e => e.taskId)));
  const times = (list: {start: string; end: string}[]) => list.map(e => e.start + '/' + e.end).sort();
  expect(times(await s.cal.port.listPrimaryBusy(WIDE))).toEqual(times(active.filter(e => !e.taskId)));
  for (const [id, refs] of m.adjustments) {
    expect(s.cal.agent.findAdjustment(id)).toEqual(refs.map(ref => ref.id));
    expect(s.cal.agent.readAdjustment(id)).toEqual(refs.map(ref => publicOf(m.events.get(ref.id)![ref.version - 1])));
  }
}

/** A refused request throws CalendarError and leaves no trace. */
async function refused(m: Model, s: Sut, call: () => unknown) {
  let error: unknown;
  try {
    await call();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(CalendarError);
  await verify(m, s);
}

function newIds<T extends {id: string}>(known: ReadonlyMap<string, unknown>, list: readonly T[]) {
  return list.filter(item => !known.has(item.id));
}

function applyTask(old: Task | undefined, input: Omit<TaskChange, 'requestId'>, id: string): Task {
  // REVIEW-02 clears only what is named. TASK-03/PLAN-01: a completed task keeps no remaining work.
  const progress = input.progress ?? old?.progress ?? 'unknown';
  return {
    id, version: (old?.version ?? 0) + 1, title: input.title.trim(),
    goal: input.goal === null ? undefined : input.goal !== undefined ? input.goal.trim() : old?.goal,
    progress,
    remainingWork: progress === 'done' || input.remainingMinutes === null ? undefined : input.remainingWork ?? old?.remainingWork,
    actualMinutes: input.actualMinutes === null ? undefined : input.actualMinutes ?? old?.actualMinutes,
    remainingMinutes: progress === 'done' ? 0 : input.remainingMinutes === null ? undefined : input.remainingMinutes ?? old?.remainingMinutes,
  };
}

function remember(m: Model, sent: Sent) {
  m.sent.push(sent);
}

type Cmd = fc.AsyncCommand<Model, Sut>;
const command = (label: string, run: (m: Model, s: Sut) => Promise<void>): Cmd => ({
  check: () => true, run, toString: () => label,
});

const titleArb = fc.oneof({weight: 6, arbitrary: fc.constantFrom('联调', '动车', '阅读', ' 脚本 ')}, {weight: 1, arbitrary: fc.constant('  ')});
const stepsArb = fc.oneof({weight: 8, arbitrary: fc.integer({min: 1, max: 8})}, {weight: 1, arbitrary: fc.integer({min: -1, max: 0})});
const gridArb = fc.integer({min: 0, max: 135});
const staleArb = fc.oneof({weight: 5, arbitrary: fc.constant(0)}, {weight: 1, arbitrary: fc.constantFrom(-1, 1)});
const optBool = fc.option(fc.boolean(), {nil: undefined});
const optMinutes = fc.option(fc.oneof(fc.integer({min: 0, max: 180}), fc.constant(null)), {nil: undefined});

// CAL-04/TASK-02: the owner creates an event, optionally linked to an existing or a new task.
const ownerCreate = (parallel: fc.Arbitrary<boolean | undefined>) => fc.record({
  title: titleArb, at: gridArb, steps: stepsArb, locked: optBool, parallel, pick: fc.nat(),
  link: fc.constantFrom('none', 'none', 'task', 'new', 'missing'), newTask: fc.constantFrom('研读', '研读', '  '),
}).map(v => command('userCreate ' + JSON.stringify(v), async (m, s) => {
  const tasks = [...m.tasks.keys()];
  const taskId = v.link === 'task' && tasks.length ? tasks[v.pick % tasks.length] : v.link === 'missing' ? 'missing-task' : undefined;
  const newTask = v.link === 'new' ? v.newTask : undefined;
  const start = gridStart(v.at), end = start + v.steps * 15 * MINUTE;
  const input: CalendarChange = {requestId: key(m), action: 'save', title: v.title, start: iso(start), end: iso(end),
    locked: v.locked, parallel: v.parallel, taskId, newTask};
  const ok = v.title.trim() !== '' && end > start && taskId !== 'missing-task' && (newTask === undefined || newTask.trim() !== '');
  if (!ok) return refused(m, s, () => s.cal.change(input));
  s.cal.change(input);
  const [created] = newIds(m.events, [...s.cal.agenda().events]);
  let linked = taskId;
  if (newTask !== undefined) {
    const [task] = newIds(m.tasks, s.cal.tasks());
    m.tasks.set(task.id, applyTask(undefined, {title: newTask}, task.id));
    linked = task.id;
  }
  m.events.set(created.id, [{
    id: created.id, calendarId: 'local', timeZone: 'Etc/GMT-8', title: v.title.trim(), start: input.start!, end: input.end!,
    source: 'user', locked: v.locked ?? true, parallel: v.parallel ?? false, deleted: false, taskId: linked, version: 1,
    updatedAt: iso(m.clock.ms),
  }]);
  remember(m, {label: 'userCreate', agent: false, result: undefined, send: async s2 => s2.cal.change(input),
    conflict: async s2 => s2.cal.change({...input, title: input.title + '改'})});
  await verify(m, s);
}));
const userCreate = ownerCreate(optBool);
// CAL-06: the owner allows parallel work during a trip.
const userCreateTrip = ownerCreate(fc.constant(true));

// CAL-04/AUTH-01: owner edits keep ID, source and lock unless the owner changes them, and check the version.
const userEdit = fc.record({
  pick: fc.nat(), stale: staleArb, title: fc.option(titleArb, {nil: undefined}), times: fc.constantFrom('keep', 'move', 'end'),
  at: gridArb, steps: stepsArb, locked: optBool, parallel: optBool, pickTask: fc.nat(),
  link: fc.constantFrom('keep', 'keep', 'task', 'unlink', 'new', 'both'),
}).map(v => command('userEdit ' + JSON.stringify(v), async (m, s) => {
  const ids = [...m.events.keys()];
  if (!ids.length) return;
  const old = latest(m, ids[v.pick % ids.length]);
  const tasks = [...m.tasks.keys()];
  const existing = tasks.length ? tasks[v.pickTask % tasks.length] : 'missing-task';
  const taskId = v.link === 'task' || v.link === 'both' ? existing : v.link === 'unlink' ? null : undefined;
  const newTask = v.link === 'new' || v.link === 'both' ? '新任务' : undefined;
  const start = v.times === 'move' ? iso(gridStart(v.at)) : undefined;
  const end = v.times === 'move' ? iso(gridStart(v.at) + v.steps * 15 * MINUTE)
    : v.times === 'end' ? iso(Date.parse(old.start) + v.steps * 15 * MINUTE) : undefined;
  const input: CalendarChange = {requestId: key(m), action: 'save', id: old.id, version: old.version + v.stale,
    title: v.title, start, end, locked: v.locked, parallel: v.parallel, taskId, newTask};
  const hasEdits = [v.title, start, end, v.locked, v.parallel, taskId, newTask].some(value => value !== undefined);
  const title = v.title !== undefined ? v.title.trim() : old.title;
  const [a, b] = span({start: start ?? old.start, end: end ?? old.end});
  const ok = v.stale === 0 && !old.deleted && hasEdits && !(newTask !== undefined && taskId != null) &&
    (typeof taskId !== 'string' || m.tasks.has(taskId)) && title !== '' && b > a;
  if (!ok) return refused(m, s, () => s.cal.change(input));
  s.cal.change(input);
  let linked = taskId === null ? undefined : taskId ?? old.taskId;
  if (newTask !== undefined) {
    const [task] = newIds(m.tasks, s.cal.tasks());
    m.tasks.set(task.id, applyTask(undefined, {title: newTask}, task.id));
    linked = task.id;
  }
  m.events.get(old.id)!.push({...old, title, start: start ?? old.start, end: end ?? old.end,
    locked: v.locked ?? old.locked, parallel: v.parallel ?? old.parallel, taskId: linked,
    version: old.version + 1, updatedAt: iso(m.clock.ms)});
  remember(m, {label: 'userEdit', agent: false, result: undefined, send: async s2 => s2.cal.change(input),
    conflict: async s2 => s2.cal.change({...input, parallel: !(input.parallel ?? false)})});
  await verify(m, s);
}));

// AUTH-02/TASK-03: soft delete and restore toggle only the deleted flag, never with other edits.
const userDelete = fc.record({
  pick: fc.nat(), stale: staleArb, action: fc.constantFrom('delete' as const, 'restore' as const),
  stray: fc.oneof({weight: 6, arbitrary: fc.constant(false)}, {weight: 1, arbitrary: fc.constant(true)}),
}).map(v => command('userDelete ' + JSON.stringify(v), async (m, s) => {
  const ids = [...m.events.keys()];
  if (!ids.length) return;
  const old = latest(m, ids[v.pick % ids.length]);
  const input: CalendarChange = {requestId: key(m), action: v.action, id: old.id, version: old.version + v.stale,
    locked: v.stray ? false : undefined};
  const ok = v.stale === 0 && old.deleted === (v.action === 'restore') && !v.stray;
  if (!ok) return refused(m, s, () => s.cal.change(input));
  s.cal.change(input);
  m.events.get(old.id)!.push({...old, deleted: v.action === 'delete', version: old.version + 1, updatedAt: iso(m.clock.ms)});
  remember(m, {label: v.action, agent: false, result: undefined, send: async s2 => s2.cal.change(input),
    conflict: async s2 => s2.cal.change({...input, version: (input.version ?? 0) + 1})});
  await verify(m, s);
}));

const progressArb = fc.option(fc.constantFrom('unknown' as const, 'not-started' as const, 'partial' as const, 'done' as const), {nil: undefined});
const taskFields = fc.record({
  title: titleArb, progress: progressArb, actualMinutes: optMinutes, remainingMinutes: optMinutes,
  remainingWork: fc.option(fc.constantFrom('异常处理', '收尾'), {nil: undefined}),
  goal: fc.option(fc.oneof(fc.constantFrom('准备演示', ' 面试 '), fc.constant(null)), {nil: undefined}),
});

// TASK-01/REVIEW-02: owner task edits are versioned and clear only the measurements they name.
const saveTask = fc.record({fields: taskFields, update: fc.boolean(), pick: fc.nat(), stale: staleArb, spurious: fc.boolean()})
  .map(v => command('saveTask ' + JSON.stringify(v), async (m, s) => {
    const tasks = [...m.tasks.values()];
    const old = v.update && tasks.length ? tasks[v.pick % tasks.length] : undefined;
    const input: TaskChange = {requestId: key(m), ...v.fields,
      id: old?.id, version: old ? old.version + v.stale : v.spurious ? 1 : undefined};
    const ok = v.fields.title.trim() !== '' && (old ? v.stale === 0 : !v.spurious);
    if (!ok) return refused(m, s, () => s.cal.saveTask(input));
    s.cal.saveTask(input);
    const id = old?.id ?? newIds(m.tasks, s.cal.tasks())[0].id;
    m.tasks.set(id, applyTask(old, input, id));
    remember(m, {label: 'saveTask', agent: false, result: undefined, send: async s2 => s2.cal.saveTask(input),
      conflict: async s2 => s2.cal.saveTask({...input, title: input.title + '改'})});
    await verify(m, s);
  }));

// REVIEW-02: one feedback turn updates several tasks atomically, or none of them.
const saveProgress = fc.record({
  changes: fc.array(fc.record({pick: fc.nat(), stale: staleArb, fields: taskFields}), {minLength: 1, maxLength: 3}),
}).map(v => command('saveProgress ' + JSON.stringify(v), async (m, s) => {
  const tasks = [...m.tasks.values()];
  if (!tasks.length) return;
  const request = key(m);
  const picked = v.changes.map(c => tasks[c.pick % tasks.length]);
  const changes: TaskChange[] = v.changes.map((c, i) => ({
    requestId: request + ':' + i, ...c.fields, id: picked[i].id, version: picked[i].version + c.stale,
  }));
  const ok = new Set(picked.map(t => t.id)).size === picked.length &&
    v.changes.every(c => c.stale === 0 && c.fields.title.trim() !== '');
  if (!ok) return refused(m, s, () => s.cal.agent.saveProgress(changes));
  s.cal.agent.saveProgress(changes);
  changes.forEach((change, i) => m.tasks.set(picked[i].id, applyTask(picked[i], change, picked[i].id)));
  remember(m, {label: 'saveProgress', agent: false, result: undefined, send: async s2 => s2.cal.agent.saveProgress(changes),
    conflict: async s2 => s2.cal.agent.saveProgress([{...changes[0], title: changes[0].title + '改'}, ...changes.slice(1)])});
  await verify(m, s);
}));

/** Agent writes consume an armed fault. `reject` refuses; a lost receipt still commits. */
async function agentCall<T>(m: Model, call: () => Promise<T>, committed: () => boolean, rejected: T | 'error') {
  const armed = m.fault;
  m.fault = 'none';
  let value: T | undefined, error: unknown;
  try {
    value = await call();
  } catch (caught) {
    error = caught;
  }
  if (armed === 'reject') {
    if (rejected === 'error') expect(error).toBeInstanceOf(CalendarError);
    else expect(value).toEqual(rejected);
    return {armed, value: undefined, error};
  }
  if (committed() && (armed === 'lost' || armed === 'lost-read')) {
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(CalendarError);
    expect(String(error)).toContain('lost receipt');
    if (armed === 'lost-read') m.blockRead = true;
    return {armed, value: undefined, error: undefined};
  }
  return {armed, value, error};
}

// CAL-01/REC-01/REC-02: the planner's create is idempotent per key and survives a lost receipt.
const createStudy = fc.record({title: titleArb, at: gridArb, steps: stepsArb, taskTitle: titleArb})
  .map(v => command('createStudy ' + JSON.stringify(v), async (m, s) => {
    const k = key(m);
    const start = gridStart(v.at), end = start + v.steps * 15 * MINUTE;
    const input = {title: v.title, start: iso(start), end: iso(end), timeZone: 'Etc/GMT-8', description: 'ChronoMind-' + k,
      idempotencyKey: k, task: {id: 'plan:' + k, title: v.taskTitle, goal: '演示'}};
    const ok = v.title.trim() !== '' && v.taskTitle.trim() !== '' && end > start;
    let added: LocalEvent | undefined;
    const outcome = await agentCall(m, () => s.cal.port.createStudyEvent(input), () => {
      [added] = newIds(m.events, s.cal.agenda().events);
      return !!added;
    }, {rejected: true});
    if (outcome.armed === 'reject' || !ok) {
      if (outcome.armed !== 'reject') {
        expect(outcome.error).toBeUndefined();
        expect(outcome.value).toEqual({rejected: true});
      }
      return verify(m, s);
    }
    expect(outcome.error).toBeUndefined();
    expect(added).toBeDefined();
    if (outcome.value) expect(outcome.value).toEqual({id: added!.id});
    m.tasks.set('plan:' + k, applyTask(undefined, {title: v.taskTitle, goal: '演示'}, 'plan:' + k));
    m.events.set(added!.id, [{
      id: added!.id, calendarId: 'local', title: v.title, description: input.description, start: input.start, end: input.end,
      timeZone: 'Etc/GMT-8', source: 'agent', taskId: 'plan:' + k, locked: false, parallel: false, deleted: false, version: 1,
      updatedAt: iso(m.clock.ms),
    }]);
    remember(m, {label: 'createStudy', agent: true, result: {id: added!.id},
      send: s2 => s2.cal.port.createStudyEvent(input),
      conflict: s2 => s2.cal.port.createStudyEvent({...input, title: input.title + '改'})});
    await verify(m, s);
  }));

type ItemSpec =
  | {kind: 'move'; pick: number; movable: boolean; at: number; steps: number; effort: 'deep' | 'light'; stale: 'none' | 'version' | 'taskVersion' | 'from' | 'title'}
  | {kind: 'continue'; pick: number; at: number; steps: number; effort: 'deep' | 'light'; stale: 'none' | 'taskVersion'}
  | {kind: 'parallel'; pick: number; enabled: boolean; offset: number; steps: number; effort: 'deep' | 'light'; title: string;
    fit?: ParallelFit};
const effortArb = fc.constantFrom('deep' as const, 'light' as const);
// The model's classification. Mostly a pair the matrix admits, sometimes any pair or none at all.
const fitArb: fc.Arbitrary<ParallelFit | undefined> = fc.oneof(
  {weight: 3, arbitrary: fc.constantFrom<ParallelFit>({host: 'seated', activity: 'reading'}, {host: 'seated', activity: 'listening'},
    {host: 'walking', activity: 'listening'})},
  {weight: 2, arbitrary: fc.record({host: fc.constantFrom('seated' as const, 'walking' as const, 'other' as const),
    activity: fc.constantFrom('listening' as const, 'reading' as const, 'other' as const)})},
  {weight: 1, arbitrary: fc.constant(undefined)},
);
const parallelArb = fc.record({kind: fc.constant('parallel' as const), pick: fc.nat(), enabled: fc.boolean(),
  offset: fc.integer({min: 0, max: 4}), steps: fc.integer({min: 1, max: 4}), effort: effortArb,
  title: fc.constantFrom('阅读', '背单词', '开会'), fit: fitArb});
const itemArb: fc.Arbitrary<ItemSpec> = fc.oneof(
  {weight: 4, arbitrary: fc.record({kind: fc.constant('move' as const), pick: fc.nat(), movable: fc.boolean(), at: gridArb, steps: fc.integer({min: 1, max: 8}),
    effort: effortArb, stale: fc.constantFrom('none' as const, 'none' as const, 'none' as const, 'version' as const,
      'taskVersion' as const, 'from' as const, 'title' as const)})},
  {weight: 1, arbitrary: fc.record({kind: fc.constant('continue' as const), pick: fc.nat(), at: gridArb, steps: fc.integer({min: 1, max: 8}),
    effort: effortArb, stale: fc.constantFrom('none' as const, 'none' as const, 'taskVersion' as const)})},
  {weight: 1, arbitrary: parallelArb},
);

function buildItem(m: Model, spec: ItemSpec): ChangeItem | undefined {
  const at = (i: number, steps: number) => ({start: iso(gridStart(i)), end: iso(gridStart(i) + steps * 15 * MINUTE)});
  if (spec.kind === 'continue') {
    const tasks = [...m.tasks.values()];
    if (!tasks.length) return;
    const task = tasks[spec.pick % tasks.length];
    return {taskId: task.id, taskVersion: task.version + (spec.stale === 'taskVersion' ? 1 : 0), title: task.title,
      effort: spec.effort, ...at(spec.at, spec.steps)};
  }
  // Half the items target events the agent may use, the rest any event, including locked or deleted ones.
  const all = currentEvents(m);
  const usable = all.filter(e => !e.deleted && (spec.kind === 'move' ? spec.movable && !e.locked :
    spec.enabled && e.parallel && Date.parse(e.end) > m.clock.ms));
  const events = usable.length ? usable : all;
  if (!events.length) return;
  const event = events[spec.pick % events.length];
  if (spec.kind === 'parallel') {
    // An enabled item starts inside the host and no earlier than now. The clock moves in quarter hours.
    const start = (spec.enabled ? Math.max(Date.parse(event.start), m.clock.ms) : Date.parse(event.start)) + spec.offset * 15 * MINUTE;
    return {title: spec.title, effort: spec.effort, parallelWith: event.id, start: iso(start), end: iso(start + spec.steps * 15 * MINUTE),
      ...spec.fit ? {fit: spec.fit} : {}};
  }
  const task = event.taskId === undefined ? undefined : m.tasks.get(event.taskId);
  return {
    id: event.id, version: event.version + (spec.stale === 'version' ? 1 : 0), taskId: event.taskId,
    taskVersion: task && task.version + (spec.stale === 'taskVersion' ? 1 : 0),
    title: spec.stale === 'title' ? event.title + '改' : event.title,
    fromStart: spec.stale === 'from' ? iso(Date.parse(event.start) + 15 * MINUTE) : event.start, fromEnd: event.end,
    effort: spec.effort, ...at(spec.at, spec.steps),
  };
}

/** Checks the documented write-time rules on the state an adjustment produced. */
function checkCommitted(m: Model, before: Model['events'], items: ChangeItem[], ids: string[], prefs: HardPreferences) {
  const now = m.clock.ms;
  const buffer = prefs.bufferMinutes * MINUTE;
  const active = activeEvents(m);
  expect(new Set(ids).size).toBe(ids.length);
  items.forEach((item, k) => {
    const event = latest(m, ids[k]);
    const [a, b] = span(event);
    if (item.id) {
      // AUTH-01/REC-03: only an unlocked, live, unchanged original may move, keeping its ID.
      const old = before.get(item.id)!.at(-1)!;
      expect(old.locked || old.deleted).toBe(false);
      expect(old.version).toBe(item.version);
      expect([old.start, old.end, old.title, old.taskId]).toEqual([item.fromStart, item.fromEnd, item.title, item.taskId]);
      if (item.extend) {
        // DAY-02: an extension keeps its start and only adds time that has not yet passed.
        expect(a).toBe(Date.parse(old.start));
        expect(b).toBeGreaterThan(Math.max(Date.parse(old.end), now));
      } else if (Date.parse(old.start) <= now) {
        // CAL-02/DAY-02: a started event moves only as an unexecuted follower inside a confirmed extension.
        const first = items[0];
        const task = item.taskId === undefined ? undefined : m.tasks.get(item.taskId);
        expect(k > 0 && first.extend === true).toBe(true);
        expect(task !== undefined && task.progress !== 'partial' && !task.actualMinutes).toBe(true);
        expect(Date.parse(first.fromEnd!) <= Date.parse(old.start) && Date.parse(old.start) < Date.parse(first.end)).toBe(true);
        expect(now).toBeLessThan(Math.min(Date.parse(old.end), Date.parse(first.end)));
        expect(a).toBeGreaterThanOrEqual(Date.parse(first.end));
        expect(b - a).toBe(Date.parse(old.end) - Date.parse(old.start));
      }
    } else {
      expect(before.has(ids[k])).toBe(false);
      expect(event).toMatchObject({source: 'agent', locked: false, version: 1});
    }
    if (item.taskId) {
      const task = m.tasks.get(item.taskId)!;
      expect(task.progress).not.toBe('done');
      expect(task.version).toBe(item.taskVersion);
    }
    // CAL-03: hard preferences and conflicts hold on the resulting calendar.
    if (!item.extend) expect(a).toBeGreaterThanOrEqual(now);
    expect((b - a) / MINUTE).toBeGreaterThanOrEqual(prefs.slotMinMinutes);
    expect((b - a) / MINUTE).toBeLessThanOrEqual(prefs.slotMaxMinutes);
    let host: LocalEvent | undefined;
    if (item.parallelWith !== undefined) {
      // CAL-06: only inside an enabled, live host. The host itself does not move.
      host = active.find(e => e.id === item.parallelWith);
      expect(host?.parallel).toBe(true);
      // Only a classified pair the matrix admits.
      expect(admits(item.fit, item.effort)).toBe(true);
      expect(a >= Date.parse(host!.start) && b <= Date.parse(host!.end)).toBe(true);
    }
    for (const other of active) {
      if (other.id === event.id || other.id === host?.id) continue;
      const [x, y] = span(other);
      expect(x < b + buffer && y > a - buffer, 'conflicts with ' + other.id).toBe(false);
    }
    const day = localDay(a);
    const used = active.filter(e => e.taskId).reduce((sum, e) => {
      const [x, y] = span(e);
      return sum + Math.max(0, Math.min(y, day + DAY) - Math.max(x, day)) / MINUTE;
    }, 0);
    expect(used).toBeLessThanOrEqual(prefs.dailyCapMinutes);
  });
}

/** Task-linked minutes on the local day that starts at `day`, over the given events. */
const linkedMinutes = (events: readonly LocalEvent[], day: number) => events.filter(e => e.taskId).reduce((sum, e) =>
  sum + Math.max(0, Math.min(Date.parse(e.end), day + DAY) - Math.max(Date.parse(e.start), day)) / MINUTE, 0);

/** CAL-06: a lone new activity inside a live parallel host, in a classified pair the matrix admits, with free time around it. */
function mustAcceptParallel(m: Model, item: ChangeItem, prefs: HardPreferences) {
  const host = m.events.get(item.parallelWith!) && latest(m, item.parallelWith!);
  if (!host || host.deleted || !host.parallel || item.taskId !== undefined || !admits(item.fit, item.effort)) return false;
  const [a, b] = span(item);
  const length = (b - a) / MINUTE;
  if (length < prefs.slotMinMinutes || length > prefs.slotMaxMinutes) return false;
  // Quiet hours here are 00:00–00:01, and a slot never crosses midnight.
  if (a < m.clock.ms || a < Date.parse(host.start) || b > Date.parse(host.end) || a < localDay(a) + MINUTE || b > localDay(a) + DAY) return false;
  const buffer = prefs.bufferMinutes * MINUTE;
  const others = activeEvents(m).filter(e => e.id !== host.id);
  if (others.some(e => Date.parse(e.start) < b + buffer && Date.parse(e.end) > a - buffer)) return false;
  // The new activity becomes a task, and a linked host still counts towards the cap.
  return linkedMinutes(activeEvents(m), localDay(a)) + length <= prefs.dailyCapMinutes;
}

/** A lone, valid move of an unlocked future event to a free slot, or a valid parallel activity, must not be refused. */
function mustAccept(m: Model, items: ChangeItem[], prefs: HardPreferences) {
  if (items.length === 1 && items[0].parallelWith !== undefined) return mustAcceptParallel(m, items[0], prefs);
  if (items.length !== 1 || !items[0].id || items[0].extend) return false;
  const [item] = items;
  const length = (Date.parse(item.end) - Date.parse(item.start)) / MINUTE;
  if (length < prefs.slotMinMinutes || length > prefs.slotMaxMinutes) return false;
  const old = latest(m, item.id!);
  const task = old.taskId === undefined ? undefined : m.tasks.get(old.taskId);
  const [a, b] = span(item);
  const buffer = prefs.bufferMinutes * MINUTE;
  if (old.locked || old.deleted || item.version !== old.version || item.title !== old.title || item.fromStart !== old.start ||
      item.fromEnd !== old.end || item.taskVersion !== task?.version || task?.progress === 'done') return false;
  if (Date.parse(old.start) <= m.clock.ms || a < m.clock.ms || b > localDay(a) + DAY) return false;
  const others = activeEvents(m).filter(e => e.id !== old.id);
  if (others.some(e => Date.parse(e.start) < b + buffer && Date.parse(e.end) > a - buffer)) return false;
  return linkedMinutes(others, localDay(a)) + (old.taskId ? (b - a) / MINUTE : 0) <= prefs.dailyCapMinutes;
}

// Counts parallel activities that committed, so the CAL-06 checks above are known to have run.
let committedParallel = 0;

/** Applies a confirmed adjustment and checks that it committed all items or none. */
async function runAdjustment(m: Model, s: Sut, items: ChangeItem[], v: {buffer: number; wrongApproval: boolean}) {
  const plan: Adjustment = {id: key(m), reason: '用户确认调整', items, status: 'writing', createdAt: iso(m.clock.ms)};
  const prefs = prefsWith(v.buffer);
  const expectAccept = !v.wrongApproval && mustAccept(m, plan.items, prefs);
  const before = new Map([...m.events].map(([id, versions]) => [id, [...versions]]));
  const outcome = await agentCall(m,
    async () => s.cal.agent.applyAdjustment(plan, v.wrongApproval ? 'other' : plan.id, prefs, new Map()),
    () => s.cal.agent.findAdjustment(plan.id) !== undefined, 'error');
  const ids = s.cal.agent.findAdjustment(plan.id);
  if (!ids) {
    if (outcome.armed !== 'reject') {
      expect(outcome.error).toBeInstanceOf(CalendarError);
      expect(expectAccept, 'a valid move or parallel activity was refused').toBe(false);
    }
    return verify(m, s);
  }
  expect(outcome.armed).not.toBe('reject');
  expect(outcome.error).toBeUndefined();
  if (outcome.value) expect(outcome.value).toEqual(ids);
  const agenda = s.cal.agenda();
  plan.items.forEach((item, k) => {
    if (item.id) {
      const old = latest(m, item.id);
      m.events.get(item.id)!.push({...old, start: item.start, end: item.end, version: old.version + 1, updatedAt: iso(m.clock.ms)});
      return;
    }
    const created = agenda.events.find(e => e.id === ids[k])!;
    let taskId = item.taskId;
    if (!taskId) {
      // A new parallel slot creates its own task.
      taskId = created.taskId!;
      expect(m.tasks.has(taskId)).toBe(false);
      m.tasks.set(taskId, applyTask(undefined, {title: item.title}, taskId));
    }
    m.events.set(ids[k], [{id: ids[k], calendarId: 'local', title: item.title, start: item.start, end: item.end,
      timeZone: 'Etc/GMT-8', taskId, locked: false, parallel: false, source: 'agent', deleted: false, version: 1,
      updatedAt: iso(m.clock.ms)}]);
  });
  m.adjustments.set(plan.id, ids.map(id => ({id, version: latest(m, id).version})));
  checkCommitted(m, before, plan.items, ids, prefs);
  committedParallel += plan.items.filter(item => item.parallelWith !== undefined).length;
  remember(m, {label: 'adjust', agent: true, result: ids,
    send: async s2 => s2.cal.agent.applyAdjustment(plan, plan.id, prefs, new Map()),
    conflict: async s2 => s2.cal.agent.applyAdjustment({...plan, items: plan.items.map(item =>
      ({...item, end: iso(Date.parse(item.end) + 15 * MINUTE)}))}, plan.id, prefs, new Map())});
  await verify(m, s);
}

const approvalArb = {buffer: fc.constantFrom(0, 15),
  wrongApproval: fc.oneof({weight: 8, arbitrary: fc.constant(false)}, {weight: 1, arbitrary: fc.constant(true)})};

// AUTH-01/AUTH-03/CAL-03/REC-03: a confirmed adjustment commits all items or none, never touching locked or deleted events.
const adjust = fc.record({items: fc.oneof({weight: 3, arbitrary: fc.tuple(itemArb)},
  {weight: 2, arbitrary: fc.array(itemArb, {minLength: 2, maxLength: 3})}), ...approvalArb})
  .map(v => command('adjust ' + JSON.stringify(v), async (m, s) => {
    const items = v.items.map(spec => buildItem(m, spec));
    if (items.some(item => !item)) return;
    await runAdjustment(m, s, items as ChangeItem[], v);
  }));

// CAL-06: a lone activity during a trip commits exactly when the host, the classified pair and the free time allow it.
const adjustParallel = fc.record({item: parallelArb, ...approvalArb}).map(v => command('adjustParallel ' + JSON.stringify(v), async (m, s) => {
  const item = buildItem(m, v.item);
  if (item) await runAdjustment(m, s, [item], v);
}));

// DAY-02: extend the current event and push the following events back by the same amount.
const extendChain = fc.record({pick: fc.nat(), movable: fc.boolean(), steps: fc.integer({min: 1, max: 4}),
  followers: fc.integer({min: 0, max: 2}), effort: effortArb, ...approvalArb})
  .map(v => command('extend ' + JSON.stringify(v), async (m, s) => {
    const live = activeEvents(m).sort((x, y) => Date.parse(x.start) - Date.parse(y.start));
    const pool = v.movable && live.some(e => !e.locked) ? live.filter(e => !e.locked) : live;
    if (!pool.length) return;
    const first = pool[v.pick % pool.length];
    const shift = v.steps * 15 * MINUTE;
    const item = (e: LocalEvent, extend: boolean): ChangeItem => ({
      id: e.id, version: e.version, taskId: e.taskId, taskVersion: e.taskId === undefined ? undefined : m.tasks.get(e.taskId)!.version,
      title: e.title, fromStart: e.start, fromEnd: e.end, effort: v.effort, start: extend ? e.start : iso(Date.parse(e.start) + shift),
      end: iso(Date.parse(e.end) + shift), ...(extend ? {extend: true} : {}),
    });
    const next = live.filter(e => e.id !== first.id && Date.parse(e.start) >= Date.parse(first.end)).slice(0, v.followers);
    await runAdjustment(m, s, [item(first, true), ...next.map(e => item(e, false))], v);
  }));

// REC-01/REC-03: re-sending an acknowledged request changes nothing, even after later edits or a restart.
const replay = fc.nat().map(pick => command('replay #' + pick, async (m, s) => {
  if (!m.sent.length) return;
  const sent = m.sent[pick % m.sent.length];
  if (!sent.agent) {
    expect(await sent.send(s)).toEqual(sent.result);
    return verify(m, s);
  }
  const outcome = await agentCall(m, () => sent.send(s), () => true, sent.label === 'createStudy' ? {rejected: true} : 'error');
  if (outcome.armed === 'none') {
    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toEqual(sent.result);
  }
  await verify(m, s);
}));

// REC-01: a reused request ID with different content is refused rather than applied or silently ignored.
const conflict = fc.nat().map(pick => command('conflict #' + pick, async (m, s) => {
  if (!m.sent.length) return;
  const sent = m.sent[pick % m.sent.length];
  if (!sent.agent) return refused(m, s, () => sent.conflict(s));
  const create = sent.label === 'createStudy';
  const outcome = await agentCall(m, () => sent.conflict(s), () => false, create ? {rejected: true} : 'error');
  if (outcome.armed !== 'reject') {
    if (create) expect(outcome.value).toEqual({rejected: true});
    else expect(outcome.error).toBeInstanceOf(CalendarError);
  }
  await verify(m, s);
}));

// REC-04: everything visible survives closing and reopening the same directory.
const restart = fc.constant(command('restart', async (m, s) => {
  s.cal.close();
  s.cal = consoleCalendar(s.dir, () => s.clock.ms);
  m.fault = 'none';
  m.blockRead = false;
  await verify(m, s);
}));

const advance = fc.integer({min: 1, max: 8}).map(steps => command('advance ' + steps * 15 + 'min', async (m, s) => {
  m.clock.ms += steps * 15 * MINUTE;
  await verify(m, s);
}));

const arm = fc.constantFrom<Fault>('reject', 'lost', 'lost-read').map(fault => command('arm ' + fault, async (m, s) => {
  s.cal.arm(fault);
  m.fault = fault;
}));

describe('local calendar model', () => {
  test('CAL-04/TASK-01..03/AUTH-01..03/REC-01..04/DAY-02: owner edits, agent writes, replays, faults and restarts match the documented model', async () => {
    const commands = fc.commands([
      userCreate, userCreate, userCreateTrip, userEdit, userDelete, saveTask, saveProgress, createStudy, createStudy,
      adjust, adjust, adjust, adjustParallel, adjustParallel, extendChain, extendChain, replay, conflict, restart, advance, arm,
    ], {maxCommands: 40, size: 'max'});
    await fc.assert(fc.asyncProperty(commands, async cmds => {
      const dir = mkdtempSync(join(tmpdir(), 'cm-calendar-model-'));
      const clock = {ms: START};
      const real: Sut = {dir, clock, cal: consoleCalendar(dir, () => clock.ms)};
      try {
        await fc.asyncModelRun(() => ({
          model: {clock, events: new Map(), tasks: new Map(), sent: [], adjustments: new Map(), fault: 'none' as Fault, blockRead: false, seq: 0},
          real,
        }), cmds);
      } finally {
        real.cal.close();
        rmSync(dir, {recursive: true, force: true});
      }
    }), pbtParams({seedOffset: 501, stateful: true, numRuns: 150}));
    // A smaller PBT_RUNS may legitimately reach none.
    if (process.env.PBT_RUNS === undefined) expect(committedParallel, 'no parallel activity was ever accepted').toBeGreaterThan(0);
  }, 120_000);
  test('DAY-02: extending the running event and pushing back its followers commits exactly when no follower has been started', async () => {
    const progressArb = fc.oneof({weight: 4, arbitrary: fc.constant('unknown')}, fc.constantFrom('not-started', 'partial', 'worked', 'done'));
    const chainArb = fc.record({
      offset: fc.integer({min: 0, max: 4}), first: fc.integer({min: 1, max: 6}), firstProgress: fc.constantFrom('unknown', 'partial', 'done'),
      followers: fc.array(fc.record({gap: fc.integer({min: 0, max: 2}), steps: fc.integer({min: 1, max: 4}), progress: progressArb}), {maxLength: 2}),
      shift: fc.integer({min: 1, max: 4}), buffer: fc.constantFrom(0, 15), at: fc.integer({min: -30, max: 240}),
      // Mostly around the scheduled handoff, where DAY-02 asks whether to extend.
      handoff: fc.option(fc.integer({min: -10, max: 40}), {freq: 2}),
    });
    await fc.assert(fc.asyncProperty(chainArb, async v => {
      const dir = mkdtempSync(join(tmpdir(), 'cm-calendar-day02-'));
      const clock = {ms: BASE + 8 * 60 * MINUTE};
      const cal = consoleCalendar(dir, () => clock.ms);
      try {
        // Back-to-back confirmed study events from 14:30, each with its own task.
        let cursor = BASE + (14 * 60 + 30 + v.offset * 15) * MINUTE;
        const specs = [{gap: 0, steps: v.first, progress: v.firstProgress}, ...v.followers];
        for (const [i, spec] of specs.entries()) {
          cursor += spec.gap * 15 * MINUTE;
          const end = cursor + spec.steps * 15 * MINUTE;
          await cal.port.createStudyEvent({title: '任务' + i, start: iso(cursor), end: iso(end), timeZone: 'Etc/GMT-8',
            idempotencyKey: 'k' + i, task: {id: 't' + i, title: '任务' + i, goal: '演示'}});
          if (spec.progress !== 'unknown') {
            cal.saveTask({requestId: 'p' + i, id: 't' + i, version: 1, title: '任务' + i,
              progress: spec.progress === 'worked' ? 'not-started' : spec.progress as LocalTask['progress'],
              actualMinutes: spec.progress === 'worked' ? 10 : undefined});
          }
          cursor = end;
        }
        const events = [...cal.agenda().events].sort((x, y) => Date.parse(x.start) - Date.parse(y.start));
        const tasks = new Map(cal.tasks().map(t => [t.id, t]));
        clock.ms = v.handoff === null ? Date.parse(events[0].start) + v.at * MINUTE : Date.parse(events[0].end) + v.handoff * MINUTE;
        const now = clock.ms;
        const shift = v.shift * 15 * MINUTE;
        const items: ChangeItem[] = events.map((e, i) => ({
          id: e.id, version: e.version, taskId: e.taskId, taskVersion: tasks.get(e.taskId!)!.version, title: e.title,
          fromStart: e.start, fromEnd: e.end, effort: 'deep', start: i ? iso(Date.parse(e.start) + shift) : e.start,
          end: iso(Date.parse(e.end) + shift), ...(i ? {} : {extend: true}),
        }));
        // Expected from DAY-02 and CAL-02/03: the extension must still matter, chain gaps keep the buffer,
        // and an event whose start has passed moves only if the user has not started it.
        const [first] = items;
        const newEnd = Date.parse(first.end);
        const ok = Date.parse(first.end) - Date.parse(first.start) <= 120 * MINUTE && newEnd > now &&
          tasks.get(first.taskId!)!.progress !== 'done' &&
          events.slice(1).every((e, i) => Date.parse(e.start) - Date.parse(events[i].end) >= v.buffer * MINUTE) &&
          items.slice(1).every(item => {
            const task = tasks.get(item.taskId!)!;
            if (task.progress === 'done') return false;
            if (Date.parse(item.fromStart!) > now) return true;
            return task.progress !== 'partial' && !task.actualMinutes && now < Date.parse(item.fromEnd!) &&
              Date.parse(first.fromEnd!) <= Date.parse(item.fromStart!) && Date.parse(item.fromStart!) < newEnd;
          });
        const before = {agenda: cal.agenda(), tasks: cal.tasks(), history: events.map(e => cal.history(e.id))};
        const plan: Adjustment = {id: 'day02', reason: '整体顺延', items, status: 'writing', createdAt: iso(now)};
        const prefs = prefsWith(v.buffer);
        let error: unknown;
        try {
          expect(cal.agent.applyAdjustment(plan, plan.id, {...prefs, dailyCapMinutes: 480}, new Map())).toEqual(events.map(e => e.id));
        } catch (caught) {
          error = caught;
        }
        if (!ok) {
          expect(error).toBeInstanceOf(CalendarError);
          expect({agenda: cal.agenda(), tasks: cal.tasks(), history: events.map(e => cal.history(e.id))}).toEqual(before);
          return;
        }
        expect(error).toBeUndefined();
        for (const [i, e] of events.entries()) {
          expect(cal.history(e.id)).toEqual([...before.history[i], {...before.history[i].at(-1), start: items[i].start, end: items[i].end,
            version: e.version + 1, updatedAt: iso(now)}]);
        }
      } finally {
        cal.close();
        rmSync(dir, {recursive: true, force: true});
      }
    }), pbtParams({seedOffset: 502, numRuns: 200}));
  }, 120_000);
});
