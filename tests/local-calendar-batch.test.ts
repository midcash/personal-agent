import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, test} from 'vitest';
import {openLocalCalendar} from '../src/adapters/local-calendar.ts';
import {CalendarDomainError, assertBatchFits, type CalendarBatch, type CalendarChange} from '../src/core/calendar.ts';

const at = (clock: string) => '2026-12-15T' + clock + ':00+08:00';
const now = () => Date.parse(at('09:00'));
const create = {kind: 'create', title: '新增演练', start: at('10:00'), end: at('11:00')} as const;
const move = {
  kind: 'update', id: 'target', expectedVersion: 1, title: '阅读论文', start: at('11:00'), end: at('12:00'),
} as const;
const batch: CalendarBatch = {
  approval: {approvalId: 'approved-1', confirmedAt: at('09:00')},
  idempotencyKey: 'proposal-1:v1',
  changes: [create, move],
};
const domain = (code: CalendarDomainError['code']) => (err: unknown) =>
  err instanceof CalendarDomainError && err.code === code;

function fixture(dbPath: string) {
  const calendar = openLocalCalendar(dbPath, {now});
  const target = calendar.createUserEvent({
    id: move.id, title: '原来标题', description: '备注', locked: false, start: create.start, end: create.end,
  }).event;
  return {calendar, ports: calendar.asAgentPorts(), target};
}

describe('approved calendar batch', () => {
  test('validates final state, binds an ordered receipt across restart and reads live rows independently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-batch-'));
    const path = join(dir, 'calendar.sqlite');
    try {
      const {calendar, ports} = fixture(path);
      let written;
      try {
        assert.equal(ports.reconciler.readBatch(batch), undefined);
        written = ports.committer.applyBatch(batch);
        const [created, moved] = written;
        assert.equal(created.source, 'agent');
        assert.equal(created.locked, false);
        assert.equal(moved.id, move.id);
        assert.equal(moved.version, 2);
        assert.equal(moved.source, 'user');
        assert.equal(moved.description, '备注');
        assert.equal(moved.start, move.start);
        assert.deepEqual(ports.reconciler.readBatch(batch), {events: written});
      } finally {
        calendar.close();
      }
      const reopened = openLocalCalendar(path, {now: () => Date.parse(at('14:00'))});
      try {
        const resumed = reopened.asAgentPorts();
        assert.deepEqual(resumed.reconciler.readBatch(batch), {events: written});
        assert.deepEqual(resumed.committer.applyBatch(batch), written);
        assert.equal(reopened.listEvents().length, 2);
        const edited = reopened.updateUserEvent(move.id, {title: '人工修改', locked: true}).event;
        assert.deepEqual(resumed.reconciler.readBatch(batch), {events: [written[0], edited]});
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  test('rejects changes to receipt, key, operation order or content, even for independent reads', () => {
    const {calendar, ports} = fixture(':memory:');
    try {
      const original = ports.committer.applyBatch(batch);
      for (const patch of [
        {changes: [move, create]},
        {changes: [move]},
        {changes: [create, {...move, description: '未经授权'}]},
        {changes: [create, {...move, id: 'another'}]},
        {approval: {...batch.approval, approvalId: 'other'}},
        {approval: {...batch.approval, confirmedAt: at('09:01')}},
        {idempotencyKey: 'another-key'},
      ]) {
        const altered = {...batch, ...patch};
        assert.throws(() => ports.committer.applyBatch(altered), domain('idempotency_conflict'));
        assert.throws(() => ports.reconciler.readBatch(altered), domain('idempotency_conflict'));
      }
      assert.deepEqual(ports.reconciler.readBatch(batch), {events: original});
      assert.equal(calendar.listEvents().length, 2);
    } finally {
      calendar.close();
    }
  });

  test('rechecks current rows after drafting, including newly locked, changed, deleted and overlapping events', () => {
    for (const scenario of ['locked', 'version_conflict', 'already_deleted', 'overlap'] as const) {
      const {calendar, ports, target} = fixture(':memory:');
      try {
        assertBatchFits(batch.changes, [target], now());
        if (scenario === 'locked') calendar.updateUserEvent(move.id, {locked: true});
        if (scenario === 'version_conflict') calendar.updateUserEvent(move.id, {title: '变更'});
        if (scenario === 'already_deleted') calendar.softDeleteEvent(move.id);
        if (scenario === 'overlap') calendar.createUserEvent({title: '插入', start: move.start, end: move.end});
        const before = calendar.listEvents();
        assert.throws(() => ports.committer.applyBatch(batch), domain(scenario));
        assert.deepEqual(calendar.listEvents(), before);
        assert.equal(ports.reconciler.readBatch(batch), undefined);
      } finally {
        calendar.close();
      }
    }
  });

  test('an expected version ahead of the stored version rejects the whole batch without a receipt', () => {
    const {calendar, ports, target} = fixture(':memory:');
    try {
      const future = {...batch, changes: [create, {...move, expectedVersion: target.version + 1}]};
      assert.throws(() => ports.committer.applyBatch(future), domain('version_conflict'));
      assert.deepEqual(calendar.listEvents(), [target]);
      assert.equal(ports.reconciler.readBatch(future), undefined);
    } finally {
      calendar.close();
    }
  });

  test('rolls back the first operation and receipt if the second SQL mutation fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-batch-'));
    const path = join(dir, 'calendar.sqlite');
    const {calendar, ports, target} = fixture(path);
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TRIGGER fail_update BEFORE UPDATE ON calendar_events BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
      assert.throws(() => ports.committer.applyBatch(batch), /injected failure/);
      assert.deepEqual(calendar.listEvents(), [target]);
      assert.equal(ports.reconciler.readBatch(batch), undefined);
      db.exec('DROP TRIGGER fail_update');
      assert.equal(ports.committer.applyBatch(batch).length, 2);
      assert.equal(calendar.listEvents().length, 2);
    } finally {
      db.close();
      calendar.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  test('rejects malformed or expired intervals, duplicate targets, internal overlap and missing approvals', () => {
    const {calendar, ports, target} = fixture(':memory:');
    try {
      const invalid: [CalendarChange[], CalendarDomainError['code']][] = [
        [[], 'invalid_batch'],
        [[move, {...move, start: at('13:00'), end: at('14:00')}], 'invalid_batch'],
        [[{...move, id: 'missing'}], 'not_found'],
        [[move, {...create, end: at('11:01')}], 'overlap'],
        [[{...move, start: at('08:45')}], 'invalid_interval'],
        [[{...move, start: '2026-12-15T10:00:01+08:00'}], 'invalid_interval'],
        [[{...move, start: '2026-12-15T03:00:00Z'}], 'invalid_interval'],
        [[{...move, end: '2026-12-15T13:00:00+09:00'}], 'invalid_interval'],
        [[{...move, end: '2026-12-16T00:01:00+08:00'}], 'invalid_interval'],
        [[{...move, end: move.start}], 'invalid_interval'],
      ];
      for (const [changes, code] of invalid) {
        assert.throws(() => ports.committer.applyBatch({...batch, changes}), domain(code));
      }
      assert.throws(() => ports.committer.applyBatch({...batch, approval: {approvalId: '', confirmedAt: ''}}), domain('approval_required'));
      assert.throws(() => ports.committer.applyBatch({...batch, idempotencyKey: ' '}), domain('invalid_batch'));
      assert.deepEqual(calendar.listEvents(), [target]);
    } finally {
      calendar.close();
    }
  });
});
