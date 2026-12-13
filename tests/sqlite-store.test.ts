import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'vitest';
import {DEFAULT_HARD_PREFERENCES, type StudyTaskRecord} from '../src/core/schemas.ts';
import {openControlPlaneStore, type ControlPlaneStore} from '../src/adapters/sqlite-store.ts';

function acquire(store: ControlPlaneStore, key: string) {
  const claim = store.beginIdempotency(key, 'notion');
  assert.equal(claim.acquired, true);
  return claim.attemptId;
}

describe('ControlPlaneStore (SQLite ledger, dedup, preferences, DAG cache)', () => {
  test.each(['commit', 'fail'])('a late %s from a failed attempt cannot settle its retry', late => {
    const store = openControlPlaneStore(':memory:', {now: () => 0});
    try {
      const key = 'retry';
      const first = acquire(store, key);
      store.failIdempotency(key, first, 'timed out');
      const second = acquire(store, key);
      const pending = store.getIdempotency(key);
      assert.throws(() => {
        if (late === 'commit') store.commitIdempotency(key, first, 'late result');
        else store.failIdempotency(key, first, 'late failure');
      }, /attempt/i);
      assert.notEqual(first, second);
      assert.equal(pending?.status, 'PENDING');
      assert.equal(pending.result, undefined);
      assert.deepEqual(store.getIdempotency(key), pending);
      assert.equal(store.beginIdempotency(key, 'notion').acquired, false);
      store.commitIdempotency(key, second, 'current result');
      const replay = store.beginIdempotency(key, 'notion');
      assert.equal(replay.acquired, false);
      assert.equal(replay.existing.result, 'current result');
    } finally {
      store.close();
    }
  });

  test('only successful settlements consume retention slots, in commit order even with a fixed clock', () => {
    const store = openControlPlaneStore(':memory:', {now: () => 0, idempotencyRetentionWindow: 2});
    try {
      const first = acquire(store, 'A');
      store.failIdempotency('A', first, 'timeout');
      store.failIdempotency('failed', acquire(store, 'failed'), '429');
      const retry = acquire(store, 'A');
      store.commitIdempotency('B', acquire(store, 'B'), 'b');
      store.commitIdempotency('A', retry, 'a');
      const pending = acquire(store, 'pending');
      assert.equal(store.getIdempotency('A')?.status, 'COMMITTED');
      assert.equal(store.getIdempotency('B')?.status, 'COMMITTED');
      store.commitIdempotency('C', acquire(store, 'C'), 'c');
      assert.equal(store.getIdempotency('B'), undefined);
      assert.equal(store.getIdempotency('A')?.result, 'a');
      assert.equal(store.getIdempotency('C')?.result, 'c');
      assert.equal(store.getIdempotency('failed')?.status, 'FAILED');
      assert.equal(store.getIdempotency('pending')?.status, 'PENDING');
      const next = acquire(store, 'B');
      assert.throws(() => store.failIdempotency('B', pending, 'wrong key'), /attempt/i);
      store.commitIdempotency('B', next, 'new b');
      assert.equal(store.getIdempotency('A'), undefined);
      store.commitIdempotency('pending', pending, 'done');
    } finally {
      store.close();
    }
  });

  test('duplicate deliveries do not evict or refresh distinct Feishu events across restarts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-events-'));
    const open = () => openControlPlaneStore(path.join(dir, 'events.sqlite'), {eventDedupWindow: 2});
    let store = open();
    try {
      assert.equal(store.recordInboundEventOnce('A'), true);
      for (let i = 0; i < 20; i++) assert.equal(store.recordInboundEventOnce('A'), false);
      assert.equal(store.recordInboundEventOnce('B'), true);
      store.close();
      store = open();
      assert.equal(store.recordInboundEventOnce('B'), false);
      assert.equal(store.recordInboundEventOnce('A'), false);
      assert.equal(store.recordInboundEventOnce('C'), true);
      assert.equal(store.recordInboundEventOnce('B'), false);
      assert.equal(store.recordInboundEventOnce('C'), false);
      assert.equal(store.recordInboundEventOnce('A'), true);
    } finally {
      store.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('only pending entries can be settled and a late failure cannot reopen a committed write', () => {
    const store = openControlPlaneStore(':memory:');
    try {
      const key = 'write';
      const attempt = acquire(store, key);
      store.commitIdempotency(key, attempt, {page: 1});
      assert.throws(() => store.failIdempotency(key, attempt, 'late'), /pending/i);
      assert.throws(() => store.commitIdempotency(key, attempt, {page: 2}), /pending/i);
      assert.throws(() => store.commitIdempotency('missing', attempt, {}), /pending/i);
      assert.throws(() => store.failIdempotency('missing', attempt, {}), /pending/i);
      const replay = store.beginIdempotency(key, 'notion');
      assert.equal(replay.acquired, false);
      assert.deepEqual(replay.existing?.result, {page: 1});
      const failed = acquire(store, 'retry');
      store.failIdempotency('retry', failed, '429');
      assert.throws(() => store.commitIdempotency('retry', failed, {}), /pending/i);
      assert.equal(store.beginIdempotency('retry', 'notion').acquired, true);
    } finally {
      store.close();
    }
  });

  test.each([
    {stateVersion: 1}, {stateVersion: 2}, {stateVersion: 3, topicId: 'other'},
  ])('rejects stale versions and changed topic bindings without partial writes (%j)', change => {
    const store = openControlPlaneStore(':memory:');
    const time = '2026-12-12T09:00:00+08:00';
    const task: StudyTaskRecord = {
      taskId: 'task', topicId: 't1', topic: 'Raft', state: 'SCHEDULED', stateVersion: 1,
      conversationId: null, scheduledStart: null, scheduledEnd: null, calendarEventId: null,
      traceId: null, createdAt: time, updatedAt: time,
    };
    try {
      store.upsertStudyTask(task);
      const completed = {...task, state: 'COMPLETED' as const, stateVersion: 2};
      store.upsertStudyTask(completed);
      assert.throws(() => store.upsertStudyTask({...task, ...change, topic: 'wrong'}), /version|topicId/i);
      assert.deepEqual(store.getStudyTask(task.taskId), completed);
    } finally {
      store.close();
    }
  });

  test('enforces Feishu event_id dedup, idempotency ledger lifecycle, and durable compensation queue', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-store-'));
    const dbPath = path.join(dir, 'control-plane.sqlite');
    let store = openControlPlaneStore(dbPath, {
      now: () => Date.parse('2026-12-12T09:00:00+08:00'),
    });
    try {
      // Feishu inbound event dedup
      assert.equal(store.recordInboundEventOnce('feishu-ev-1'), true);
      assert.equal(store.recordInboundEventOnce('feishu-ev-1'), false);
      assert.equal(store.recordInboundEventOnce('feishu-ev-2'), true);

      // Idempotency ledger: PENDING blocks duplicate, COMMITTED returns cached result, FAILED allows retry
      const first = store.beginIdempotency('notion:mastered:t1', 'notion_write');
      assert.equal(first.acquired, true);

      const dupWhilePending = store.beginIdempotency('notion:mastered:t1', 'notion_write');
      assert.equal(dupWhilePending.acquired, false);
      assert.equal(dupWhilePending.existing?.status, 'PENDING');

      store.failIdempotency('notion:mastered:t1', first.attemptId, {reason: '429'});
      const retryAfterFail = store.beginIdempotency('notion:mastered:t1', 'notion_write');
      assert.equal(retryAfterFail.acquired, true);

      store.commitIdempotency('notion:mastered:t1', retryAfterFail.attemptId, {pageId: 'page-99'});
      const replayAfterCommit = store.beginIdempotency('notion:mastered:t1', 'notion_write');
      assert.equal(replayAfterCommit.acquired, false);
      assert.equal(replayAfterCommit.existing?.status, 'COMMITTED');
      assert.deepEqual(replayAfterCommit.existing?.result, {pageId: 'page-99'});

      // Durable compensation queue
      store.enqueueCompensation('notion:done:t1', 'updateToLearnStatus', {topicId: 't1', status: 'Done'}, '429');
      store.enqueueCompensation('notion:done:t1', 'updateToLearnStatus', {topicId: 't1', status: 'Done'}, '503');
      store.close();
      store = openControlPlaneStore(dbPath);
      const pending = store.listPendingCompensations();
      assert.equal(pending.length, 1);
      assert.equal(pending[0].idempotencyKey, 'notion:done:t1');
      assert.equal(pending[0].status, 'PENDING');
      assert.deepEqual(pending[0].payload, {topicId: 't1', status: 'Done'});
      assert.equal(pending[0]?.attempts, 2);
      assert.equal(pending[0]?.lastError, '503');

      store.markCompensationResolved('notion:done:t1');
      assert.equal(store.listPendingCompensations().length, 0);

      // Preferences & knowledge DAG snapshot
      assert.deepEqual(store.getHardPreferences(), DEFAULT_HARD_PREFERENCES);
      const updatedPrefs = store.saveHardPreferences({...DEFAULT_HARD_PREFERENCES, dailyCapMinutes: 150});
      assert.equal(updatedPrefs.dailyCapMinutes, 150);

      store.replaceKnowledgeSnapshot(
        [{id: 't1', topic: 'Raft', status: 'Backlog', difficulty: 'L3', estMinutes: 45, prerequisites: []}],
        [],
      );
      const snap = store.getKnowledgeSnapshot();
      assert.equal(snap.toLearn.length, 1);
      assert.equal(snap.toLearn[0]?.topic, 'Raft');
      assert.ok(snap.syncedAt);
    } finally {
      store.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});
