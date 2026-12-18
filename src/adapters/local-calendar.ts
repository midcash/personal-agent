import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {openConsoleDatabase} from './sqlite-store.ts';
import {DEFAULT_TIME_ZONE, instant, nowInDefaultZone, range} from '../core/calendar-time.ts';
import {fitsAdjustment, type AdjustmentConstraint} from '../core/adjustment-rules.ts';
import {CalendarError} from '../core/calendar-port.ts';
import type {CalendarTimeWindow, CreateStudyEventInput} from '../core/ports.ts';
import type {CalendarEvent, HardPreferences} from '../core/schemas.ts';
import type {Adjustment, Agenda, CalendarChange, ChangeItem, LocalEvent, LocalTask, TaskChange} from '../core/console-contracts.ts';

type Task = Omit<LocalTask, 'pending'>;
type Move = {
  requestId: string; id: string; version: number; taskVersion?: number;
  start: string; end: string; effort: 'light' | 'deep';
};
type Approval = {move: Move; preferences: HardPreferences};
type Constraints = ReadonlyMap<string, AdjustmentConstraint>;
type AdjustmentRef = Pick<LocalEvent, 'id' | 'version' | 'taskId'>;

// Older receipts stored the IDs alone. Their original request also records
// each previous version, and a creation always starts at revision one.
function adjustmentRefs(result: string, items: ChangeItem[]) {
  const refs: (AdjustmentRef | string)[] = JSON.parse(result);
  if (!Array.isArray(refs) || !refs.length || refs.length !== items.length) throw new CalendarError('调整回执不完整');
  return refs.map((ref, i) => {
    const item = items[i];
    const version = (item.version ?? 0) + 1;
    const createdTask = !item.id && !item.taskId && !!item.parallelWith;
    const legacy = typeof ref === 'string';
    const saved = legacy ? {id: ref, version, taskId: item.taskId} : ref;
    if (!saved?.id || (item.id && saved.id !== item.id) || saved.version !== version ||
        (createdTask ? !legacy && !saved.taskId : saved.taskId !== item.taskId)) {
      throw new CalendarError('调整回执与原请求不一致');
    }
    // Only legacy parallel creations lack an independently recorded task ID.
    return {...saved, legacyTask: legacy && createdTask};
  });
}

const schema = `
  CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS events (
    id TEXT NOT NULL, version INTEGER NOT NULL, current INTEGER NOT NULL,
    payload TEXT NOT NULL, PRIMARY KEY(id, version)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS current_event ON events(id) WHERE current=1;
  CREATE TABLE IF NOT EXISTS receipts (
    scope TEXT NOT NULL, request_id TEXT NOT NULL, request TEXT NOT NULL,
    result_id TEXT NOT NULL, PRIMARY KEY(scope, request_id)
  );
`;

function publicEvent({description: _marker, ...event}: LocalEvent): LocalEvent {
  return event;
}

function checkVersion(input: {id?: string; version?: number}, current?: {version: number}) {
  if (input.id === undefined && input.version === undefined) return;
  if (!input.id || !current || current.version !== input.version) {
    throw new CalendarError('记录已变更或不存在，请刷新后重试');
  }
}

function interval(start?: string, end?: string) {
  if (!start || !end) throw new CalendarError('请填写起止时间');
  try {
    range(start, end);
    return {start, end};
  } catch {
    throw new CalendarError('请检查起止时间和时区');
  }
}

// The calendar is a separate source of truth from the planning ledger.
// Replaying an acknowledged request never changes the current event.
export function openLocalCalendar(dataDir: string, now: () => number) {
  const db = openConsoleDatabase(join(dataDir, 'calendar.sqlite'));
  try {
    db.exec(schema);
  } catch (error) {
    db.close();
    throw error;
  }
  const calendarId = 'local';
  const timestamp = () => nowInDefaultZone(now());

  function once(scope: string, key: string, request: object, write: () => string): string {
    if (!key) throw new CalendarError('缺少请求标识');
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT request,result_id FROM receipts WHERE scope=? AND request_id=?').get(scope, key);
      const json = JSON.stringify(request);
      let result: string;
      if (row) {
        if (!isDeepStrictEqual(JSON.parse(String(row.request)), JSON.parse(json))) {
          throw new CalendarError('同一请求标识不能用于不同操作');
        }
        result = String(row.result_id);
      } else {
        result = write();
        db.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?)').run(scope, key, json, result);
      }
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function getTask(id: string): Task {
    const row = db.prepare('SELECT payload FROM tasks WHERE id=?').get(id);
    if (!row) throw new CalendarError('关联任务不存在');
    return JSON.parse(String(row.payload));
  }

  function writeTask(input: Omit<TaskChange, 'requestId'>, newId?: string): string {
    const old = input.id === undefined ? undefined : getTask(input.id);
    checkVersion(input, old);
    const progress = input.progress ?? old?.progress ?? 'unknown';
    const task: Task = {
      id: old?.id ?? newId ?? randomUUID(), version: (old?.version ?? 0) + 1,
      title: input.title.trim(), goal: input.goal === null ? undefined : input.goal?.trim() ?? old?.goal,
      progress,
      remainingWork: progress === 'done' || input.remainingMinutes === null ? undefined : input.remainingWork ?? old?.remainingWork,
      actualMinutes: input.actualMinutes === null ? undefined : input.actualMinutes ?? old?.actualMinutes,
      remainingMinutes: progress === 'done' ? 0 : input.remainingMinutes === null ? undefined : input.remainingMinutes ?? old?.remainingMinutes,
    };
    if (!task.title) throw new CalendarError('请填写任务名称');
    if (old) {
      db.prepare('UPDATE tasks SET payload=? WHERE id=?').run(JSON.stringify(task), task.id);
    } else {
      db.prepare('INSERT INTO tasks VALUES (?, ?)').run(task.id, JSON.stringify(task));
    }
    return task.id;
  }

  function taskRows(): Task[] {
    return db.prepare('SELECT payload FROM tasks ORDER BY rowid').all().map(row => JSON.parse(String(row.payload)));
  }

  // One user turn may correct several tasks. No partial feedback if any version is stale.
  function saveProgress(changes: TaskChange[]) {
    if (!changes.length) return;
    once('progress', changes[0].requestId, changes, () => {
      const seen = new Set<string>();
      for (const change of changes) {
        if (!change.id || seen.has(change.id)) throw new CalendarError('进度反馈需要逐项对应已有任务');
        seen.add(writeTask(change));
      }
      return changes[0].requestId;
    });
  }

  function events(): LocalEvent[] {
    return db.prepare('SELECT payload FROM events WHERE current=1 ORDER BY rowid').all()
      .map(row => JSON.parse(String(row.payload)));
  }

  function history(id: string): LocalEvent[] {
    return db.prepare('SELECT payload FROM events WHERE id=? ORDER BY version').all(id)
      .map(row => publicEvent(JSON.parse(String(row.payload))));
  }

  function current(id: string): LocalEvent {
    const row = db.prepare('SELECT payload FROM events WHERE id=? AND current=1').get(id);
    if (!row) throw new CalendarError('日程不存在');
    return JSON.parse(String(row.payload));
  }

  function record(event: LocalEvent) {
    if (!event.title.trim()) throw new CalendarError('请填写日程名称');
    db.prepare('UPDATE events SET current=0 WHERE id=? AND current=1').run(event.id);
    db.prepare('INSERT INTO events VALUES (?, ?, 1, ?)').run(event.id, event.version, JSON.stringify(event));
    return event.id;
  }

  function change(input: CalendarChange, seedId?: string) {
    once('user-event', input.requestId, input, () => {
      const old = input.id === undefined ? undefined : current(input.id);
      checkVersion(input, old);
      const {action, requestId: _key, id: _id, version: _version, ...patch} = input;
      const hasEdits = Object.values(patch).some(value => value !== undefined);
      if (action !== 'save') {
        if (!old || (action !== 'delete' && action !== 'restore') || old.deleted !== (action === 'restore') || hasEdits) {
          throw new CalendarError('请选择可删除或恢复的日程');
        }
        return record({...old, deleted: action === 'delete', version: old.version + 1, updatedAt: timestamp()});
      }
      if (!hasEdits) throw new CalendarError('请填写日程内容');
      if (old?.deleted) throw new CalendarError('请先恢复已删除日程');
      if (input.newTask !== undefined && input.taskId != null) throw new CalendarError('只能关联一个任务');
      let taskId = old?.taskId;
      if (input.taskId !== undefined) taskId = input.taskId === null ? undefined : getTask(input.taskId).id;
      if (input.newTask !== undefined) taskId = writeTask({title: input.newTask});
      return record({
        id: old?.id ?? seedId ?? randomUUID(), calendarId, timeZone: DEFAULT_TIME_ZONE,
        title: input.title?.trim() ?? old?.title ?? '',
        ...interval(input.start ?? old?.start, input.end ?? old?.end),
        source: old?.source ?? 'user', description: old?.description,
        locked: input.locked ?? old?.locked ?? true, parallel: input.parallel ?? old?.parallel ?? false,
        deleted: false, taskId, version: (old?.version ?? 0) + 1, updatedAt: timestamp(),
      });
    });
  }

  function createStudyEvent(input: CreateStudyEventInput) {
    const id = once('agent', input.idempotencyKey, input, () => {
      const {task, title, description, start, end} = input;
      const taskId = writeTask({title: task?.title ?? title, goal: task?.goal}, task?.id);
      return record({
        id: randomUUID(), calendarId, title, description, ...interval(start, end), timeZone: DEFAULT_TIME_ZONE,
        source: 'agent', taskId, locked: false, parallel: false, deleted: false, version: 1, updatedAt: timestamp(),
      });
    });
    return {id};
  }

  function prepare(item: ChangeItem, updatedAt: string, task: Task | undefined): LocalEvent {
    const times = interval(item.start, item.end);
    const old = item.id === undefined ? undefined : current(item.id);
    checkVersion(item, old);
    if (task?.version !== item.taskVersion || task?.progress === 'done') throw new CalendarError('任务进度已变化');
    if (old) {
      if (old.deleted || old.locked) throw new CalendarError('不能更改已删除或已锁定的日程');
      if (old.title !== item.title || old.taskId !== item.taskId || old.start !== item.fromStart || old.end !== item.fromEnd) {
        throw new CalendarError('原日程或任务关联已变化');
      }
      return {...old, ...times, version: old.version + 1, updatedAt};
    }
    if (item.fromStart || item.fromEnd || item.extend || (!task && !item.parallelWith)) {
      throw new CalendarError('请指定续排任务或允许并行的日程');
    }
    return {
      id: randomUUID(), calendarId, title: item.title, ...times, timeZone: DEFAULT_TIME_ZONE,
      taskId: task?.id ?? writeTask({title: item.title}), locked: false, parallel: false,
      source: 'agent', deleted: false, version: 1, updatedAt,
    };
  }

  // Event versions, new parallel tasks and the ordered receipt share one commit.
  // A rejected chain cannot leave behind a partial move or orphaned task.
  function applyAdjustment(plan: Adjustment, approvalId: string, prefs: HardPreferences, constraints: Constraints): string[] {
    if (plan.status !== 'writing' || approvalId !== plan.id || !plan.items.length) {
      throw new CalendarError('需要确认最新的具体改期方案');
    }
    const result = once('adjustment', plan.id, plan.items, () => {
      const at = now();
      const updatedAt = nowInDefaultZone(at);
      const tasks = plan.items.map(item => item.taskId === undefined ? undefined : getTask(item.taskId));
      const changes = plan.items.map((item, i) => prepare(item, updatedAt, tasks[i]));
      const ids = new Set(changes.map(e => e.id));
      if (ids.size !== changes.length) throw new CalendarError('同一日程不能重复调整');
      const final = events().filter(e => !e.deleted && !ids.has(e.id)).concat(changes);
      for (const [index, item] of plan.items.entries()) {
        const others = final.filter(e => e.id !== changes[index].id);
        const task = tasks[index];
        const goal = task && constraints.get(task.id);
        if (!fitsAdjustment(item, others, at, prefs, {task, goal, items: plan.items})) {
          throw new CalendarError('日程冲突或不符合时间约束');
        }
      }
      changes.forEach(record);
      return JSON.stringify(changes.map(({id, version, taskId}) => ({id, version, taskId})));
    });
    return adjustmentRefs(result, plan.items).map(ref => ref.id);
  }

  function adjustmentReceipt(id: string) {
    const row = db.prepare("SELECT request,result_id FROM receipts WHERE scope='adjustment' AND request_id=?").get(id);
    if (!row) return;
    const items: ChangeItem[] = JSON.parse(String(row.request));
    return adjustmentRefs(String(row.result_id), items);
  }

  function findAdjustment(id: string): string[] | undefined {
    return adjustmentReceipt(id)?.map(ref => ref.id);
  }

  // A later manual edit or deletion must not hide what this transaction committed.
  function readAdjustment(id: string): LocalEvent[] | undefined {
    const receipt = adjustmentReceipt(id);
    if (!receipt) return;
    const read = db.prepare('SELECT payload FROM events WHERE id=? AND version=?');
    return receipt.map(ref => {
      const row = read.get(ref.id, ref.version);
      if (!row) throw new CalendarError('找不到调整时的日程版本');
      const event: LocalEvent = JSON.parse(String(row.payload));
      if (event.id !== ref.id || event.version !== ref.version ||
          (ref.legacyTask ? !event.taskId : event.taskId !== ref.taskId)) {
        throw new CalendarError('日程历史与调整回执不一致');
      }
      return publicEvent(event);
    });
  }

  function move(request: Move, approval: Approval | undefined, prefs: HardPreferences, constraints: Constraints) {
    if (!approval || !isDeepStrictEqual(request, approval.move) || !isDeepStrictEqual(prefs, approval.preferences)) {
      throw new CalendarError('需要确认最新的具体改期方案');
    }
    once('agent', request.requestId, request, () => {
      const old = current(request.id);
      const item = {...request, taskId: old.taskId, title: old.title, fromStart: old.start, fromEnd: old.end};
      const task = old.taskId === undefined ? undefined : getTask(old.taskId);
      const event = prepare(item, timestamp(), task);
      const goal = task && constraints.get(task.id);
      if (!fitsAdjustment(item, events(), now(), prefs, {task, goal})) throw new CalendarError('日程冲突或不符合时间约束');
      return record(event);
    });
  }

  function windowEvents(window: CalendarTimeWindow) {
    const [a, b] = range(window.startIso, window.endIso);
    return events().filter(e => !e.deleted && instant(e.start) < b && instant(e.end) > a);
  }

  return {
    agenda(): Agenda {
      const all = events().map(publicEvent);
      const active = all.filter(e => !e.deleted);
      // Compatibility projections for PR A diagnostics. Both use the same calendar and permissions.
      return {events: active, deleted: all.filter(e => e.deleted),
        primary: active.filter(e => e.source === 'user'), study: active.filter(e => e.source === 'agent')};
    },
    history,
    tasks(): LocalTask[] {
      const at = now();
      const scheduled = new Set(events().filter(e => !e.deleted && instant(e.end) > at).map(e => e.taskId));
      return taskRows().map(task => ({...task, pending: task.progress !== 'done' && !scheduled.has(task.id)}));
    },
    saveTask(input: TaskChange) {
      once('task', input.requestId, input, () => writeTask(input));
    },
    change(input: CalendarChange) { change(input); },
    move, applyAdjustment, findAdjustment, readAdjustment, saveProgress,
    fixtures: {
      seedPrimaryEvent({id, title, start, end}: Omit<CalendarEvent, 'calendarId'>) {
        change({requestId: 'seed:' + id, action: 'save', title, start, end}, id);
      },
    },
    // Both kinds block the planner; only task-linked events count towards its daily work limit.
    studyCalendarId: calendarId,
    listPrimaryBusy: async (window: CalendarTimeWindow) =>
      windowEvents(window).filter(e => !e.taskId).map(({start, end}) => ({start, end})),
    listStudyEvents: async (window: CalendarTimeWindow) => windowEvents(window).filter(e => !!e.taskId),
    createStudyEvent,
    close: () => db.close(),
  };
}
