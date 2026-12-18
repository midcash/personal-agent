import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, onTestFinished, test} from 'vitest';
import {consoleCalendar} from '../src/adapters/console-calendar.ts';
import {CalendarError} from '../src/core/calendar-port.ts';
import {openConsoleDatabase, openControlPlaneStore} from '../src/adapters/sqlite-store.ts';
import {reconcile, writeApproved} from '../src/control-plane/calendar-write.ts';
import {DEFAULT_HARD_PREFERENCES} from '../src/core/schemas.ts';
import type {Plan} from '../src/core/planning.ts';
import {instant} from '../src/core/calendar-time.ts';
import type {Adjustment, ChangeItem, LocalEvent} from '../src/core/console-contracts.ts';

const at = (hhmm: string) => '2026-12-18T' + hhmm + ':00+08:00';
const first = {title: '联调', start: at('09:30'), end: at('10:00')};
const second = {start: at('10:30'), end: at('11:00')};
const create = {action: 'save' as const, requestId: 'create', ...first};

function fixture(now = at('08:00')) {
  const dir = mkdtempSync(join(tmpdir(), 'cm-local-calendar-'));
  const open = () => consoleCalendar(dir, () => instant(now));
  let calendar = open();
  onTestFinished(() => {
    calendar.close();
    rmSync(dir, {recursive: true, force: true});
  });
  return {calendar, dir, restart() {
    calendar.close();
    return calendar = open();
  }};
}

function replaceReceipt(dir: string, id: string, refs: unknown[]) {
  const db = openConsoleDatabase(join(dir, 'calendar.sqlite'));
  try {
    db.prepare("UPDATE receipts SET result_id=? WHERE scope='adjustment' AND request_id=?")
      .run(JSON.stringify(refs), id);
  } finally {
    db.close();
  }
}

test('CAL-04: calendar persists original ID, source, flags and traceable revisions across moves', () => {
  const {calendar, restart} = fixture();
  calendar.change(create);
  const [event] = calendar.agenda().events;
  expect(event).toMatchObject({...first, version: 1, source: 'user', locked: true, parallel: false});
  expect(calendar.tasks()).toEqual([]);
  const edit = {action: 'save' as const, requestId: 'move', id: event.id, version: 1,
    ...second, title: '调整后', parallel: true, newTask: '开发'};
  calendar.change(edit);
  const [task] = calendar.tasks();
  const fresh = restart();
  fresh.change(create);
  fresh.change(edit);
  expect(fresh.agenda().events).toEqual([expect.objectContaining({
    ...second, id: event.id, version: 2, source: 'user', title: '调整后', taskId: task.id, locked: true, parallel: true,
  })]);
  expect(fresh.history(event.id)[0]).toEqual(event);
  expect(fresh.history(event.id)).toHaveLength(2);
  expect(fresh.tasks()).toEqual([task]);
  expect(() => fresh.change({...edit, requestId: 'stale'})).toThrow(CalendarError);
  expect(() => fresh.change({...edit, title: '误用请求'})).toThrow(CalendarError);
  expect(fresh.history(event.id)).toHaveLength(2);
});

test('TASK-01..03, AUTH-02: tasks independent of event deletion, ordinary and linked events share one calendar', () => {
  const {calendar, restart} = fixture();
  const task = {requestId: 'task', title: '学习', progress: 'partial' as const, actualMinutes: 45, remainingMinutes: 25};
  calendar.saveTask(task);
  const [initial] = calendar.tasks();
  expect(initial.pending).toBe(true);
  calendar.saveTask({...task, requestId: 'link', goal: '准备演示', id: initial.id, version: 1});
  const [linked] = calendar.tasks();
  expect(linked).toMatchObject({version: 2, goal: '准备演示', pending: true});
  calendar.change({...create, taskId: initial.id});
  calendar.change({...create, ...second, requestId: 'second', taskId: initial.id});
  const [one, two] = calendar.agenda().events;
  calendar.change({action: 'delete', id: one.id, version: 1, requestId: 'remove1'});
  expect(calendar.tasks()).toEqual([{...linked, pending: false}]);
  const remove = {action: 'delete' as const, id: two.id, version: 1, requestId: 'remove2'};
  calendar.change(remove);
  const fresh = restart();
  fresh.change(remove);
  expect(fresh.agenda().deleted).toHaveLength(2);
  expect(fresh.agenda().events).toHaveLength(0);
  expect(fresh.tasks()).toEqual([linked]);
  fresh.change({...create, ...second, title: '动车', requestId: 'overlap'});
  const restore = {action: 'restore' as const, id: two.id, version: 2, requestId: 'restore'};
  fresh.change(restore);
  fresh.change(restore);
  fresh.change(remove);
  expect(fresh.agenda().events).toHaveLength(2);
  expect(fresh.history(two.id)[2]).toMatchObject({...two, version: 3});
  expect(fresh.tasks()).toEqual([{...linked, pending: false}]);
  fresh.saveTask({requestId: 'done', title: '学习', id: initial.id, version: 2, progress: 'done'});
  fresh.change({...remove, version: 3, requestId: 'remove3'});
  expect(fresh.tasks()).toEqual([{...linked, version: 3, progress: 'done', remainingMinutes: 0, pending: false}]);
});

test('TASK-03/PLAN-01: a completed task cannot retain work even if a later edit sends old values', () => {
  const {calendar, restart} = fixture();
  const stale = {title: '联调', remainingWork: '调试', remainingMinutes: 45, actualMinutes: 60};
  calendar.saveTask({...stale, requestId: 'complete', progress: 'done'});
  const [task] = calendar.tasks();
  calendar.saveTask({...stale, requestId: 'rename', id: task.id, version: task.version, title: '接口联调'});
  const [saved] = restart().tasks();
  expect(saved).toMatchObject({progress: 'done', remainingMinutes: 0, actualMinutes: 60, pending: false});
  expect(saved.remainingWork).toBeUndefined();
});

test('CAL-01/REC-02: a matching marker cannot verify a lost initial write after its task was replaced', async () => {
  const {calendar, restart} = fixture();
  const store = openControlPlaneStore(':memory:');
  onTestFinished(() => store.close());
  const ctx = {store, calendar: calendar.port, now: () => instant(at('08:00')), log: () => {}};
  const task = {title: first.title, effort: 'deep' as const, output: '演示', minutes: 30};
  const plan: Plan = {
    id: 'p1', version: 1, status: 'offered', deadline: at('12:00'),
    base: DEFAULT_HARD_PREFERENCES, preferences: DEFAULT_HARD_PREFERENCES,
    goal: {kind: 'plan', day: '今天', time: '12:00', goal: '准备演示', constraints: {}, soft: [], tasks: [task]},
    slots: [{...first, ...task, key: 'original-task', status: 'waiting'}],
  };
  calendar.arm('lost-read');
  expect(await writeApproved(ctx, plan)).toBe('unresolved');
  const [event] = calendar.agenda().events;
  calendar.change({requestId: 'replace', action: 'save', id: event.id, version: 1, newTask: '其他任务'});
  const fresh = restart();
  expect(await reconcile({...ctx, calendar: fresh.port}, store.latestPlan()!)).toBe('unresolved');
  expect(store.latestPlan()?.slots[0].status).toBe('pending');
  fresh.change({requestId: 'restore', action: 'save', id: event.id, version: 2, taskId: event.taskId});
  const [withoutTask] = await fresh.port.listStudyEvents({startIso:first.start, endIso:first.end});
  Reflect.deleteProperty(withoutTask, 'taskId');
  const incomplete = {...fresh.port, listStudyEvents: async () => [withoutTask]};
  expect(await reconcile({...ctx, calendar: incomplete}, store.latestPlan()!)).toBe('unresolved');
  expect(await reconcile({...ctx, calendar: fresh.port}, store.latestPlan()!)).toBe('done');
  expect(fresh.agenda().events).toHaveLength(1);
});

test('REC-01/02: lost receipt and failed read leave one independently verifiable creation even after restart', async () => {
  const {calendar, restart} = fixture();
  const window = {startIso: at('09:00'), endIso: at('12:00')};
  const request = {...first, idempotencyKey: 'key', description: 'ChronoMind-key',
    task: {id: 'plan:task', title: '联调', goal: '演示'}};
  calendar.arm('lost-read');
  await expect(calendar.port.createStudyEvent(request)).rejects.toThrow('lost receipt');
  await expect(calendar.port.listStudyEvents(window)).rejects.toThrow('read failure');
  const [created] = calendar.agenda().events;
  expect(created).toMatchObject({locked: false, source: 'agent', taskId: 'plan:task'});
  expect(created.description).toBeUndefined();
  const fresh = restart();
  expect(await fresh.port.listStudyEvents(window)).toEqual([expect.objectContaining({
    id: created.id, description: 'ChronoMind-key',
  })]);
  await expect(fresh.port.createStudyEvent(request)).resolves.toMatchObject({id: created.id});
  fresh.change({action: 'delete', id: created.id, requestId: 'delete', version: 1});
  await fresh.port.createStudyEvent(request);
  expect(fresh.agenda().events).toEqual([]);
  expect(fresh.tasks()).toHaveLength(1);
  expect(fresh.history(created.id)).toHaveLength(2);
});

test('AUTH-01/03: only exact, fresh approved moves of unlocked events are accepted by the agent port', () => {
  const {calendar, restart} = fixture();
  calendar.change(create);
  const [event] = calendar.agenda().events;
  const prefs = DEFAULT_HARD_PREFERENCES;
  const request = {requestId: 'agent', id: event.id, ...second, version: 1, effort: 'deep' as const};
  const approval = {move: request, preferences: prefs};
  const constraints = new Map();
  expect(() => calendar.move(request, approval, prefs, constraints)).toThrow(CalendarError);
  calendar.change({action: 'save', id: event.id, version: 1, requestId: 'unlock', locked: false});
  expect(() => calendar.move(request, approval, prefs, constraints)).toThrow(CalendarError);
  const move = {...request, version: 2};
  const confirmed = {...approval, move};
  expect(() => calendar.move(move, undefined, prefs, constraints)).toThrow(CalendarError);
  expect(() => calendar.move(move, approval, prefs, constraints)).toThrow(CalendarError);
  expect(() => calendar.move(move, confirmed, {...prefs, dailyCapMinutes: 60}, constraints)).toThrow(CalendarError);
  const quiet = {...move, start: at('23:00'), end: at('23:30')};
  expect(() => calendar.move(quiet, {...confirmed, move: quiet}, prefs, constraints)).toThrow(CalendarError);
  calendar.change({...create, ...second, requestId: 'meeting'});
  expect(() => calendar.move(move, confirmed, prefs, constraints)).toThrow(CalendarError);
  const free = {...move, start: at('11:30'), end: at('12:00')};
  const accepted = {...confirmed, move: free};
  calendar.move(free, accepted, prefs, constraints);
  const fresh = restart();
  fresh.move(free, accepted, prefs, constraints);
  expect(fresh.history(event.id)).toHaveLength(3);
  expect(fresh.history(event.id)[2]).toMatchObject({id: event.id, source: 'user', start: free.start, end: free.end});
  expect(fresh.port).not.toHaveProperty('deleteStudyEvent');
});

test('AUTH-01/03: the replanning agent receives no edit, delete, restore or lock capability', () => {
  const {calendar} = fixture();
  expect(Object.keys(calendar.agent).sort()).toEqual([
    'agenda', 'applyAdjustment', 'findAdjustment', 'history', 'readAdjustment', 'saveProgress', 'tasks',
  ]);
});

test('invalid edits cannot change metadata, leave orphaned tasks, or bypass version checks', () => {
  const {calendar} = fixture();
  calendar.change(create);
  const [event] = calendar.agenda().events;
  const edit = {action: 'save' as const, id: event.id, requestId: 'edit'};
  expect(() => calendar.change(edit)).toThrow(CalendarError);
  expect(() => calendar.change({...edit, version: 1, taskId: 'missing'})).toThrow(CalendarError);
  expect(() => calendar.change({...edit, version: 1, newTask: 'abc', end: at('08:30')})).toThrow(CalendarError);
  expect(() => calendar.change({...edit, version: 1, action: 'delete', locked: false})).toThrow(CalendarError);
  expect(() => calendar.saveTask({title: 'x', requestId: 'new', version: 1})).toThrow(CalendarError);
  expect(calendar.tasks()).toHaveLength(0);
  expect(calendar.agenda().events).toEqual([event]);
});

test('CAL-03/REC-03: task progress invalidates a previously approved move, task-linked user events count towards work limits', async () => {
  const {calendar} = fixture();
  calendar.change({...create, newTask: '联调', locked: false});
  const [event] = calendar.agenda().events;
  const [task] = calendar.tasks();
  const window = {startIso: at('09:00'), endIso: at('12:00')};
  expect(await calendar.port.listStudyEvents(window)).toHaveLength(1);
  expect(await calendar.port.listPrimaryBusy(window)).toEqual([]);
  const preferences = DEFAULT_HARD_PREFERENCES;
  const move = {id: event.id, version: 1, taskVersion: task.version, requestId: 'move', ...second, effort: 'deep' as const};
  const patch = {requestId: 'progress', id: task.id, title: task.title, version: task.version,
    progress: 'partial' as const, remainingMinutes: 15};
  calendar.saveTask(patch);
  calendar.saveTask(patch);
  expect(calendar.tasks()[0].version).toBe(2);
  expect(() => calendar.move(move, {move, preferences}, preferences, new Map())).toThrow(CalendarError);
  expect(calendar.history(event.id)).toEqual([event]);
  calendar.change({id: event.id, version: 1, action: 'save', taskId: null, requestId: 'unlink'});
  expect(await calendar.port.listStudyEvents(window)).toEqual([]);
  expect(await calendar.port.listPrimaryBusy(window)).toEqual([{start: first.start, end: first.end}]);
  expect(calendar.tasks()[0]).toMatchObject({pending: true, progress: 'partial', remainingMinutes: 15});
});

function proposal(...items: ChangeItem[]): Adjustment {
  return {items, status: 'writing', id: 'p1', createdAt: at('08:00'), reason: '用户确认改期'};
}

function shift(old: LocalEvent, start: string, end: string): ChangeItem {
  return {id: old.id, title: old.title, version: old.version, fromStart: old.start, fromEnd: old.end,
    start: at(start), end: at(end), effort: 'deep', taskId: old.taskId, taskVersion: old.taskId ? 1 : undefined};
}

test('DAY-02/REC-02: confirm the whole chain, retain IDs and recover a lost reply without repeating writes', () => {
  const {calendar, restart} = fixture('2026-12-18T15:30:00.001+08:00');
  const prefs = {...DEFAULT_HARD_PREFERENCES, slotMaxMinutes: 75, dailyCapMinutes: 135};
  for (const [title, start, end] of [
    ['联调', '14:30', '15:15'], ['脚本', '15:30', '16:00'], ['演练', '16:15', '16:45'],
  ]) {
    calendar.change({...create, requestId: title, locked: false, newTask: title, title, start: at(start), end: at(end)});
  }
  const [a,b,c] = calendar.agenda().events;
  const plan = proposal({...shift(a,'14:30','15:45'), extend:true}, shift(b,'16:00','16:30'), shift(c,'16:45','17:15'));
  const constraints = new Map();
  expect(() => calendar.agent.applyAdjustment(plan, 'other', prefs, constraints)).toThrow(CalendarError);
  expect(() => calendar.agent.applyAdjustment(plan, plan.id, {...prefs, dailyCapMinutes:134}, constraints)).toThrow(CalendarError);
  expect(() => calendar.agent.applyAdjustment(plan, plan.id, {...prefs, slotMaxMinutes:60}, constraints)).toThrow(CalendarError);
  const overlapping = proposal(...plan.items.slice(0,2), shift(c,'16:40','17:10'));
  expect(() => calendar.agent.applyAdjustment(overlapping, plan.id, prefs, constraints)).toThrow(CalendarError);
  expect(calendar.agenda().events).toEqual([a,b,c]);
  expect(calendar.agent.findAdjustment(plan.id)).toBeUndefined();
  calendar.arm('lost-read');
  expect(() => calendar.agent.applyAdjustment(plan, plan.id, prefs, constraints)).toThrow('lost receipt');
  expect(() => calendar.agent.readAdjustment(plan.id)).toThrow('read failure');
  calendar.change({action:'save', requestId:'edit', id:a.id, version:2, title:'用户已改名', taskId:c.taskId});
  calendar.change({action:'delete', requestId:'remove', id:b.id, version:2});
  const fresh = restart();
  const ids = [a.id,b.id,c.id];
  expect(fresh.agent.findAdjustment(plan.id)).toEqual(ids);
  expect(fresh.agent.readAdjustment(plan.id)).toEqual(plan.items.map(item =>
    expect.objectContaining({id:item.id, version:2, taskId:item.taskId, start:item.start, end:item.end})));
  expect(fresh.agent.applyAdjustment(plan, plan.id, prefs, constraints)).toEqual(ids);
  expect(() => fresh.agent.applyAdjustment(overlapping, plan.id, prefs, constraints)).toThrow(CalendarError);
  expect(fresh.agenda().deleted).toMatchObject([{id:b.id, version:3}]);
  expect(fresh.history(a.id).at(-1)).toMatchObject({title:'用户已改名', taskId:c.taskId, version:3});
  expect(fresh.history(c.id)).toHaveLength(2);
});

test('CAL-02/03: direct moves are stale once the original slot has started, even if the target is free', () => {
  const {calendar} = fixture('2026-12-18T09:30:00.001+08:00');
  calendar.change({...create, locked:false, newTask:'联调'});
  const [event] = calendar.agenda().events;
  const item = shift(event,'10:30','11:00');
  const prefs = DEFAULT_HARD_PREFERENCES;
  const move = {...item, id:event.id, version:event.version, requestId:'direct'};
  expect(() => calendar.move(move, {move, preferences:prefs}, prefs, new Map())).toThrow(CalendarError);
  expect(() => calendar.agent.applyAdjustment(proposal(item),'p1',prefs,new Map())).toThrow(CalendarError);
  expect(calendar.history(event.id)).toEqual([event]);
  expect(calendar.agent.findAdjustment('p1')).toBeUndefined();
});

test('CAL-03: adjustment commit rechecks deadline, goal preferences and actual task effort', () => {
  const {calendar} = fixture();
  calendar.change({...create, locked:false, newTask:'联调'});
  const [event] = calendar.agenda().events;
  const prefs = DEFAULT_HARD_PREFERENCES;
  const item = shift(event,'10:30','11:00');
  const goal = {deadline:at('11:00'), preferences:prefs, effort:'deep' as const};
  const apply = (rule:typeof goal, change=item) => calendar.agent.applyAdjustment(
    proposal(change), 'p1', prefs, new Map([[event.taskId!, rule]]));
  expect(() => apply({...goal, deadline:at('10:59')})).toThrow(CalendarError);
  expect(() => apply({...goal, preferences:{...prefs, slotMinMinutes:35}})).toThrow(CalendarError);
  expect(() => apply(goal,{...item, effort:'light'})).toThrow(CalendarError);
  const move = {...item, id:event.id, version:event.version, requestId:'direct'};
  const earlier = new Map([[event.taskId!, {...goal, deadline:at('10:59')}]]);
  expect(() => calendar.move(move, {move, preferences:prefs}, prefs, earlier)).toThrow(CalendarError);
  expect(calendar.history(event.id)).toEqual([event]);
  expect(calendar.agent.findAdjustment('p1')).toBeUndefined();
  expect(apply(goal)).toEqual([event.id]);
});

test('CAL-06: a task cannot be downgraded to light work to fit an evening train ride', () => {
  const {calendar} = fixture();
  calendar.change({...create, title:'动车', start:at('20:30'), end:at('21:30'), parallel:true});
  calendar.saveTask({requestId:'task', title:'研读文献'});
  const [task] = calendar.tasks();
  const [host] = calendar.agenda().events;
  const prefs = DEFAULT_HARD_PREFERENCES;
  const item: ChangeItem = {taskId:task.id, taskVersion:task.version, title:task.title, start:host.start,
    end:at('21:00'), parallelWith:host.id, effort:'light'};
  const goal = {deadline:at('22:00'), effort:'deep' as const, preferences:prefs};
  const apply = () => calendar.agent.applyAdjustment(proposal(item), 'p1', prefs, new Map([[task.id, goal]]));
  expect(apply).toThrow(CalendarError);
  expect(calendar.agenda().events).toEqual([host]);
  expect(calendar.agent.findAdjustment('p1')).toBeUndefined();
});

test('CAL-06: a parallel approval covers only its host, with the daily cap and other constraints intact', () => {
  const {calendar} = fixture();
  const prefs = {...DEFAULT_HARD_PREFERENCES, dailyCapMinutes:90};
  calendar.change({...create, title:'动车', parallel:true, newTask:'出差', end:at('10:30')});
  const [host] = calendar.agenda().events;
  const plan = proposal({...first, title:'阅读', effort:'light', parallelWith: host.id});
  const apply = (p:Adjustment) => calendar.agent.applyAdjustment(p,p.id,prefs,new Map());
  expect(() => apply(proposal({...plan.items[0], start:at('10:15'), end:at('10:45')}))).toThrow(CalendarError);
  expect(() => apply(proposal({...plan.items[0], parallelWith:'missing'}))).toThrow(CalendarError);
  expect(() => calendar.agent.applyAdjustment(plan, plan.id, {...prefs, dailyCapMinutes:89}, new Map())).toThrow(CalendarError);
  calendar.change({...create, requestId:'meeting'});
  expect(() => apply(plan)).toThrow(CalendarError);
  expect(calendar.tasks()).toHaveLength(1);
  const meeting = calendar.agenda().events[1];
  calendar.change({action:'delete', id:meeting.id, version:1, requestId:'remove'});
  const [id] = apply(plan);
  expect(calendar.history(host.id)).toEqual([host]);
  expect(calendar.agent.readAdjustment(plan.id)?.[0]).toMatchObject({id, title:'阅读', locked:false, source:'agent'});
  expect(calendar.tasks()).toHaveLength(2);
  const createdTask = calendar.tasks()[1];
  calendar.change({action:'save', requestId:'replace', id, version:1, taskId:host.taskId});
  expect(calendar.agent.readAdjustment(plan.id)?.[0]).toMatchObject({id, version:1, taskId:createdTask.id});
});

test('CAL-02/REC-02: old ID-only receipts still resolve a continuation to its original revision', () => {
  const {calendar, dir, restart} = fixture(at('10:15'));
  calendar.change({...create, newTask:'联调'});
  const [task] = calendar.tasks();
  const [original] = calendar.agenda().events;
  const plan = proposal({...second, title:'异常处理', effort:'deep', taskId:task.id, taskVersion:task.version});
  const apply = () => calendar.agent.applyAdjustment(plan,plan.id,DEFAULT_HARD_PREFERENCES,new Map());
  calendar.arm('reject');
  expect(apply).toThrow(CalendarError);
  expect(calendar.agent.readAdjustment(plan.id)).toBeUndefined();
  const [id] = apply();
  expect(calendar.history(original.id)).toEqual([original]);
  expect(calendar.tasks()).toHaveLength(1);
  expect(calendar.agent.readAdjustment(plan.id)?.[0]).toMatchObject({id, taskId:task.id, version:1});
  calendar.change({action:'delete', id, version:1, requestId:'remove'});
  replaceReceipt(dir, plan.id, [id]);
  const fresh = restart();
  expect(fresh.agent.applyAdjustment(plan,plan.id,DEFAULT_HARD_PREFERENCES,new Map())).toEqual([id]);
  expect(fresh.agent.readAdjustment(plan.id)?.[0]).toMatchObject({id, version:1, taskId:task.id, deleted:false});
  expect(fresh.agenda().deleted).toMatchObject([{id, version:2, deleted:true}]);
});

test('REC-02: refuse a mismatched receipt even if a later revision still matches the approved times', () => {
  const {calendar, dir} = fixture();
  calendar.change({...create, title:'动车', parallel:true});
  const [host] = calendar.agenda().events;
  const plan = proposal({...first, title:'阅读', effort:'light', parallelWith:host.id});
  const [id] = calendar.agent.applyAdjustment(plan, plan.id, DEFAULT_HARD_PREFERENCES, new Map());
  const [task] = calendar.tasks();
  calendar.change({action:'save', requestId:'lock', id, version:1, locked:true});
  for (const ref of [{id, version:2, taskId:task.id}, {id, version:1, taskId:'wrong'}, {id, version:1}]) {
    replaceReceipt(dir, plan.id, [ref]);
    expect(() => calendar.agent.readAdjustment(plan.id)).toThrow(CalendarError);
  }
  replaceReceipt(dir, plan.id, [id]);
  expect(calendar.agent.readAdjustment(plan.id)).toMatchObject([{id, version:1, taskId:task.id, locked:false}]);
  expect(calendar.history(id)).toHaveLength(2);
});

test('REVIEW-02: batch feedback is atomic, idempotent and clears only specified measurements', () => {
  const {calendar, restart} = fixture();
  for (const title of ['脚本','联调']) {
    calendar.saveTask({title, requestId:title, actualMinutes:60, remainingMinutes:30});
  }
  const initial = calendar.tasks();
  const corrections = initial.map(({id,title,version}) => ({id,title,requestId:id,version,actualMinutes:null}));
  expect(() => calendar.agent.saveProgress([corrections[0], {...corrections[1], version:2}])).toThrow(CalendarError);
  expect(calendar.tasks()).toEqual(initial);
  calendar.agent.saveProgress(corrections);
  const fresh = restart();
  fresh.agent.saveProgress(corrections);
  for (const task of fresh.tasks()) {
    expect(task.actualMinutes).toBeUndefined();
    expect(task).toMatchObject({remainingMinutes:30, version:2});
  }
});

test('AUTH-01/REC-03: stale identity, completion and lock changes reject the whole adjustment', () => {
  const {calendar} = fixture();
  const prefs = DEFAULT_HARD_PREFERENCES;
  calendar.change({...create, newTask:'联调', locked:false});
  const [source] = calendar.agenda().events;
  const item = shift(source, '10:30', '11:00');
  const apply = (plan:Adjustment) => calendar.agent.applyAdjustment(plan, plan.id, prefs, new Map());
  expect(() => apply({...proposal(item), status:'offered'})).toThrow(CalendarError);
  expect(() => apply(proposal({...item, fromStart:at('09:31')}))).toThrow(CalendarError);
  expect(() => apply(proposal({...item, title:'替换'}))).toThrow(CalendarError);
  expect(() => apply(proposal({...item, extend:true}))).toThrow(CalendarError);
  expect(() => apply(proposal(item, item))).toThrow(CalendarError);
  calendar.change({action:'save', requestId:'lock', id:source.id, version:1, locked:true});
  expect(() => apply(proposal(item))).toThrow(CalendarError);
  expect(() => apply(proposal({...item,version:2}))).toThrow(CalendarError);
  calendar.saveTask({requestId:'done', id:source.taskId, title:source.title, version:1, progress:'done'});
  const continuation = {...second, title:'续排', effort:'deep' as const, taskId:item.taskId};
  for (const taskVersion of [1,2]) expect(() => apply(proposal({...continuation,taskVersion}))).toThrow(CalendarError);
  expect(calendar.agent.readAdjustment('p1')).toBeUndefined();
  expect(calendar.history(source.id)).toHaveLength(2);
});

test('CAL-06: disabled or deleted host and expired extensions do not create work', () => {
  const {calendar} = fixture(at('10:15'));
  calendar.change({...create, title:'动车', end:at('11:30')});
  calendar.change({...create, requestId:'elapsed', locked:false});
  const [host, expired] = calendar.agenda().events;
  const apply = (item:ChangeItem) => calendar.agent.applyAdjustment(proposal(item),'p1',DEFAULT_HARD_PREFERENCES,new Map());
  const item = {...second, title:'阅读', effort:'light' as const, parallelWith:host.id};
  expect(() => apply(item)).toThrow(CalendarError);
  calendar.change({action:'save', id:host.id, version:1, parallel:true, requestId:'permit'});
  calendar.change({action:'delete', id:host.id, version:2, requestId:'remove'});
  expect(() => apply(item)).toThrow(CalendarError);
  expect(() => apply({...shift(expired,'09:30','10:15'), extend:true})).toThrow(CalendarError);
  expect(calendar.history(expired.id)).toEqual([expired]);
  expect(calendar.tasks()).toHaveLength(0);
});
