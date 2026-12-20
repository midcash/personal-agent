import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'vitest';
import {openLocalCalendar} from '../src/adapters/local-calendar.ts';
import {CalendarDomainError} from '../src/core/calendar.ts';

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

  test('AgentCalendarPort enforces least privilege, lock protection, soft-delete guard, and idempotency', () => {
    const {dbPath, cleanup} = tempDb();
    try {
      const cal = openLocalCalendar(dbPath, {now: () => Date.parse('2026-12-15T08:00:00+08:00')});
      try {
        const agent = cal.asAgentPort();
        for (const forbidden of ['softDeleteEvent', 'restoreEvent', 'updateUserEvent', 'deleteEvent', 'close']) {
          assert.equal(forbidden in agent, false, forbidden);
        }

        const userEv = cal.createUserEvent({
          title: '固定面试',
          start: '2026-12-15T09:00:00+08:00',
          end: '2026-12-15T10:00:00+08:00',
        }).event;

        const approval = {approvalId: 'appr-001', confirmedAt: '2026-12-15T08:00:00+08:00'};
        const firstReceipt = {...approval, approvalId: 'create-001'};
        assert.throws(
          () => agent.createEvent({
            title: '未确认的创建',
            start: '2026-12-15T14:00:00+08:00',
            end: '2026-12-15T14:30:00+08:00',
            idempotencyKey: 'unconfirmed',
            approval: {...approval, approvalId: ''},
          }),
          err => err instanceof CalendarDomainError && err.code === 'approval_required',
        );

        // Agent cannot mutate locked user event even with an approval receipt.
        assert.throws(
          () =>
            agent.updateUnlockedEvent({
              id: userEv.id,
              start: '2026-12-15T11:00:00+08:00',
              end: '2026-12-15T12:00:00+08:00',
              expectedVersion: 1,
              idempotencyKey: 'upd-locked',
              approval,
            }),
          err => err instanceof CalendarDomainError && err.code === 'locked',
        );

        // Agent creates unlocked event idempotently with full UUID.
        const created1 = agent.createEvent({
          approval: firstReceipt,
          title: '整理术语表',
          start: '2026-12-15T14:00:00+08:00',
          end: '2026-12-15T14:30:00+08:00',
          idempotencyKey: 'agent-create-1',
        });
        assert.match(created1.id, /^agent-ev-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        const created2 = agent.createEvent({
          approval: firstReceipt,
          title: '整理术语表',
          start: '2026-12-15T14:00:00+08:00',
          end: '2026-12-15T14:30:00+08:00',
          idempotencyKey: 'agent-create-1',
        });
        assert.equal(created1.id, created2.id);
        assert.equal(created1.source, 'agent');
        assert.equal(created1.locked, false);

        // P2-4: Reusing the same idempotencyKey with different create payload or on update must fail closed.
        assert.throws(
          () =>
            agent.createEvent({
              approval: firstReceipt,
              title: '完全不同的任务',
              start: '2026-12-15T14:00:00+08:00',
              end: '2026-12-15T14:30:00+08:00',
              idempotencyKey: 'agent-create-1',
            }),
          err => err instanceof CalendarDomainError && err.code === 'idempotency_conflict',
        );
        const createdB = agent.createEvent({
          approval: {...approval, approvalId: 'create-002'},
          title: '第二项任务',
          start: '2026-12-15T16:00:00+08:00',
          end: '2026-12-15T16:30:00+08:00',
          idempotencyKey: 'agent-create-2',
        });
        assert.throws(
          () =>
            agent.updateUnlockedEvent({
              id: createdB.id,
              title: '误用旧幂等键修改 B',
              expectedVersion: 1,
              idempotencyKey: 'agent-create-1',
              approval,
            }),
          err => err instanceof CalendarDomainError && err.code === 'idempotency_conflict',
        );

        // P2-3: Update without a valid user approval receipt is rejected.
        assert.throws(
          () =>
            agent.updateUnlockedEvent({
              id: created1.id,
              start: '2026-12-15T15:00:00+08:00',
              end: '2026-12-15T15:30:00+08:00',
              expectedVersion: 1,
              idempotencyKey: 'agent-move-no-approval',
              approval: {approvalId: '', confirmedAt: 'invalid'},
            }),
          err => err instanceof CalendarDomainError && err.code === 'approval_required',
        );

        // Agent can update unlocked event with valid approval, matching version, and idempotency.
        const moved1 = agent.updateUnlockedEvent({
          id: created1.id,
          start: '2026-12-15T15:00:00+08:00',
          end: '2026-12-15T15:30:00+08:00',
          expectedVersion: 1,
          idempotencyKey: 'agent-move-1',
          approval,
        });
        const moved2 = agent.updateUnlockedEvent({
          id: created1.id,
          start: '2026-12-15T15:00:00+08:00',
          end: '2026-12-15T15:30:00+08:00',
          expectedVersion: 1,
          idempotencyKey: 'agent-move-1',
          approval,
        });
        assert.equal(moved1.version, 2);
        assert.equal(moved2.version, 2);
        assert.equal(moved2.start, '2026-12-15T15:00:00+08:00');

        // Once user locks or soft-deletes the agent event, Agent can no longer mutate it.
        cal.updateUserEvent(created1.id, {locked: true, expectedVersion: 2});
        assert.throws(
          () =>
            agent.updateUnlockedEvent({
              id: created1.id,
              title: '越权改名',
              expectedVersion: 3,
              idempotencyKey: 'agent-move-2',
              approval: {...approval, approvalId: 'move-002'},
            }),
          err => err instanceof CalendarDomainError && err.code === 'locked',
        );

        cal.updateUserEvent(created1.id, {locked: false, expectedVersion: 3});
        cal.softDeleteEvent(created1.id, 4);
        assert.throws(
          () =>
            agent.updateUnlockedEvent({
              id: created1.id,
              title: '越权改已删日程',
              expectedVersion: 5,
              idempotencyKey: 'agent-move-3',
              approval: {...approval, approvalId: 'move-003'},
            }),
          err => err instanceof CalendarDomainError && err.code === 'already_deleted',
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
