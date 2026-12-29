import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'vitest';
import {consoleCalendar} from '../src/adapters/console-calendar.ts';
import {openLocalCalendar} from '../src/adapters/local-calendar.ts';
import {
  CalendarDomainError,
  type AgentCalendarPorts,
  type CalendarBatch,
  type CalendarReconciler,
} from '../src/core/calendar.ts';
import type {ConsoleSession} from '../src/runtime/console/sessions.ts';

// Type-check the forbidden calls without executing them.
void function checkBoundaries(ports: AgentCalendarPorts, batch: CalendarBatch, session: ConsoleSession) {
  // @ts-expect-error Readers cannot commit.
  ports.reader.applyBatch(batch);
  // @ts-expect-error Readers cannot inspect receipts.
  ports.reader.readBatch(batch);
  // @ts-expect-error Recovery cannot commit.
  ports.reconciler.applyBatch(batch);
  // @ts-expect-error A commit result is not a readback receipt.
  const bad: CalendarReconciler = {readBatch: ports.committer.applyBatch};
  // @ts-expect-error The session must not expose the underlying LocalCalendar.
  void session.calendar;
  return bad;
};

test('local and console calendars expose three distinct minimal mutable ports', () => {
  const calendar = openLocalCalendar(':memory:');
  const simulator = consoleCalendar(':memory:');
  try {
    for (const {reader, committer, reconciler} of [calendar.asAgentPorts(), simulator.ports]) {
      const ports = [reader, committer, reconciler];
      assert.equal(new Set(ports).size, 3);
      for (const port of ports) {
        assert.equal(Object.getPrototypeOf(port), Object.prototype);
        assert.equal(Object.isFrozen(port), false);
      }
      assert.deepEqual(Reflect.ownKeys(reader), ['getEvent', 'listEvents']);
      assert.deepEqual(Reflect.ownKeys(committer), ['applyBatch']);
      assert.deepEqual(Reflect.ownKeys(reconciler), ['readBatch']);
    }
  } finally {
    simulator.close();
    calendar.close();
  }
});

test('lost-read blocks only the next reconciliation, leaving reader and actual calendar unaffected', () => {
  const confirmedAt = '2026-12-15T08:00:00+08:00';
  const simulator = consoleCalendar(':memory:', () => Date.parse(confirmedAt));
  try {
    const {reader, committer, reconciler} = simulator.ports;
    const start = '2026-12-15T09:00:00+08:00';
    const end = '2026-12-15T10:00:00+08:00';
    const batch: CalendarBatch = {
      idempotencyKey: 'lost-read', approval: {approvalId: 'confirmed', confirmedAt},
      changes: [{kind: 'create', title: '阅读', start, end}],
    };
    simulator.arm('lost-read');
    assert.throws(() => committer.applyBatch(batch), /lost receipt/);
    const events = simulator.actual.listEvents();
    assert.equal(events.length, 1);
    assert.deepEqual(simulator.actual.asAgentPorts().reconciler.readBatch(batch), {events});
    assert.deepEqual(reader.listEvents({startIso: start, endIso: end}), events);
    assert.deepEqual(reader.getEvent(events[0].id), events[0]);
    assert.throws(() => reconciler.readBatch(batch), /Simulated read failure/);
    assert.deepEqual(reconciler.readBatch(batch), {events});
  } finally {
    simulator.close();
  }
});

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cal-'));
  return {
    dir,
    dbPath: path.join(dir, 'calendar.sqlite'),
    cleanup: () => fs.rmSync(dir, {recursive: true, force: true}),
  };
}

describe('LocalCalendar (SQLite unified persistent calendar)', () => {
  test('supports user CRUD, lock toggling, overlap detection, soft delete, and restore across restarts', () => {
    const {dbPath, cleanup} = tempDb();
    let tick = Date.parse('2026-12-15T09:00:00+08:00');
    const now = () => (tick += 1000);
    try {
      const cal1 = openLocalCalendar(dbPath, {now});
      const first = cal1.createUserEvent({
        title: '产品评审',
        start: '2026-12-15T10:00:00+08:00',
        end: '2026-12-15T11:00:00+08:00',
        description: '对齐里程碑',
      });
      assert.equal(first.event.source, 'user');
      assert.match(first.event.id, /^user-ev-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      assert.equal(first.event.locked, true);
      assert.equal(first.event.version, 1);
      assert.deepEqual(first.overlaps, []);

      // Overlapping second event is allowed and reports exact overlap ID.
      const second = cal1.createUserEvent({
        title: '临时对齐',
        start: '2026-12-15T10:30:00+08:00',
        end: '2026-12-15T11:30:00+08:00',
      });
      assert.deepEqual(second.overlaps, [first.event.id]);

      // Edit first event with version guard and unlock it.
      const updated = cal1.updateUserEvent(first.event.id, {
        title: '产品评审（改期）',
        start: '2026-12-15T14:00:00+08:00',
        end: '2026-12-15T15:00:00+08:00',
        locked: false,
        expectedVersion: 1,
      });
      assert.equal(updated.event.version, 2);
      assert.equal(updated.event.locked, false);
      assert.deepEqual(updated.overlaps, []);

      // Stale version fails closed.
      assert.throws(
        () => cal1.updateUserEvent(first.event.id, {title: '覆盖', expectedVersion: 1}),
        err => err instanceof CalendarDomainError && err.code === 'version_conflict',
      );

      // Soft delete second event; repeated delete without version is idempotent.
      const deleted = cal1.softDeleteEvent(second.event.id, 1);
      assert.ok(deleted.deletedAt);
      assert.equal(deleted.version, 2);
      assert.equal(cal1.softDeleteEvent(second.event.id).version, 2);
      assert.equal(cal1.listEvents().length, 1);
      assert.equal(cal1.listDeletedEvents().length, 1);
      cal1.close();

      // Reopen from disk and verify complete persistence + overlap warning on restore.
      const cal2 = openLocalCalendar(dbPath, {now});
      try {
        const active = cal2.listEvents();
        assert.equal(active.length, 1);
        assert.equal(active[0].id, first.event.id);
        assert.equal(active[0].title, '产品评审（改期）');
        assert.equal(active[0].locked, false);
        assert.equal(active[0].version, 2);

        // Add another event in second's original slot, then restore second -> returns overlap ID.
        const blocker = cal2.createUserEvent({
          title: '占坑会议',
          start: '2026-12-15T10:00:00+08:00',
          end: '2026-12-15T11:00:00+08:00',
        });
        const restored = cal2.restoreEvent(second.event.id, 2);
        assert.equal(restored.event.id, second.event.id);
        assert.equal(restored.event.deletedAt, undefined);
        assert.equal(restored.event.version, 3);
        assert.deepEqual(restored.overlaps, [blocker.event.id]);
        assert.equal(cal2.listDeletedEvents().length, 0);
      } finally {
        cal2.close();
      }
    } finally {
      cleanup();
    }
  });

  test('approved batches enforce lock protection, soft-delete guard, and idempotency', () => {
    const {dbPath, cleanup} = tempDb();
    try {
      const cal = openLocalCalendar(dbPath, {now: () => Date.parse('2026-12-15T08:00:00+08:00')});
      try {
        const {committer} = cal.asAgentPorts();
        const domain = (code: CalendarDomainError['code']) => (err: unknown) =>
          err instanceof CalendarDomainError && err.code === code;
        const userEv = cal.createUserEvent({
          title: '固定面试',
          start: '2026-12-15T09:00:00+08:00',
          end: '2026-12-15T10:00:00+08:00',
        }).event;
        const approval = {approvalId: 'appr-001', confirmedAt: '2026-12-15T08:00:00+08:00'};
        const create = {
          kind: 'create', title: '整理术语表', start: '2026-12-15T14:00:00+08:00', end: '2026-12-15T14:30:00+08:00',
        } as const;
        const createBatch = {
          approval: {...approval, approvalId: 'create-001'}, idempotencyKey: 'agent-create-1', changes: [create],
        };
        assert.throws(
          () => committer.applyBatch({
            approval: {...approval, approvalId: ''}, idempotencyKey: 'unconfirmed',
            changes: [{...create, title: '未确认的创建'}],
          }),
          domain('approval_required'),
        );
        assert.throws(
          () => committer.applyBatch({
            approval, idempotencyKey: 'upd-locked',
            changes: [{
              kind: 'update', id: userEv.id, title: userEv.title, expectedVersion: 1,
              start: '2026-12-15T11:00:00+08:00', end: '2026-12-15T12:00:00+08:00',
            }],
          }),
          domain('locked'),
        );

        const [created1] = committer.applyBatch(createBatch);
        assert.match(created1.id, /^agent-ev-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        const [created2] = committer.applyBatch(createBatch);
        assert.deepEqual(created2, created1);
        assert.equal(created1.source, 'agent');
        assert.equal(created1.locked, false);
        assert.equal(created1.version, 1);

        // Reusing the key with a different payload or operation must fail closed.
        assert.throws(
          () => committer.applyBatch({...createBatch, changes: [{...create, title: '完全不同的任务'}]}),
          domain('idempotency_conflict'),
        );
        const [createdB] = committer.applyBatch({
          approval: {...approval, approvalId: 'create-002'}, idempotencyKey: 'agent-create-2',
          changes: [{
            kind: 'create', title: '第二项任务', start: '2026-12-15T16:00:00+08:00', end: '2026-12-15T16:30:00+08:00',
          }],
        });
        assert.throws(
          () => committer.applyBatch({
            approval, idempotencyKey: createBatch.idempotencyKey,
            changes: [{
              kind: 'update', id: createdB.id, title: '误用旧幂等键修改 B', expectedVersion: 1,
              start: createdB.start, end: createdB.end,
            }],
          }),
          domain('idempotency_conflict'),
        );

        const move = {
          kind: 'update', id: created1.id, title: created1.title, expectedVersion: 1,
          start: '2026-12-15T15:00:00+08:00', end: '2026-12-15T15:30:00+08:00',
        } as const;
        const moveBatch = {approval, idempotencyKey: 'agent-move-1', changes: [move]};
        assert.throws(
          () => committer.applyBatch({
            ...moveBatch, idempotencyKey: 'agent-move-no-approval', approval: {approvalId: '', confirmedAt: 'invalid'},
          }),
          domain('approval_required'),
        );
        const [moved1] = committer.applyBatch(moveBatch);
        const [moved2] = committer.applyBatch(moveBatch);
        assert.equal(moved1.version, 2);
        assert.deepEqual(moved2, moved1);
        assert.equal(moved2.start, '2026-12-15T15:00:00+08:00');

        cal.updateUserEvent(created1.id, {locked: true, expectedVersion: 2});
        assert.throws(
          () => committer.applyBatch({
            approval: {...approval, approvalId: 'move-002'}, idempotencyKey: 'agent-move-2',
            changes: [{...move, title: '越权改名', expectedVersion: 3}],
          }),
          domain('locked'),
        );
        cal.updateUserEvent(created1.id, {locked: false, expectedVersion: 3});
        cal.softDeleteEvent(created1.id, 4);
        assert.throws(
          () => committer.applyBatch({
            approval: {...approval, approvalId: 'move-003'}, idempotencyKey: 'agent-move-3',
            changes: [{...move, title: '越权改已删日程', expectedVersion: 5}],
          }),
          domain('already_deleted'),
        );
      } finally {
        cal.close();
      }
    } finally {
      cleanup();
    }
  });
});

test('SQLite reads complete titles and notes with embedded NUL on edit, restart, delete and restore',()=>{
  const {dbPath,cleanup}=tempDb();
  let calendar=openLocalCalendar(dbPath);
  const title='摘要\u0000下半段📆';
  const description='一段\n\u0000尾注';
  try{
    const {event}=calendar.createUserEvent({title,description,start:'2026-12-15T10:00:00+08:00',end:'2026-12-15T11:00:00+08:00'});
    assert.deepEqual(calendar.listEvents(),[event]);
    const edited=calendar.updateUserEvent(event.id,{title:'\u0000📚终点',expectedVersion:1}).event;
    assert.equal(edited.description,description);
    calendar.close();
    calendar=openLocalCalendar(dbPath);
    assert.deepEqual(calendar.getEvent(event.id),edited);
    const deleted=calendar.softDeleteEvent(event.id,2);
    assert.deepEqual(calendar.listDeletedEvents(),[deleted]);
    calendar.restoreEvent(event.id,3);
    assert.equal(calendar.getEvent(event.id)?.title,edited.title);
    assert.equal(calendar.getEvent(event.id)?.description,description);
  }finally{
    calendar.close();cleanup();
  }
});
