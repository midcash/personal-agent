import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'vitest';
import {DEFAULT_HARD_PREFERENCES} from '../src/core/schemas.ts';
import {openControlPlaneStore} from '../src/adapters/sqlite-store.ts';

describe('ControlPlaneStore (SQLite ledger, dedup, preferences, DAG cache)', () => {
  test('enforces Feishu event_id dedup, idempotency ledger lifecycle, and durable compensation queue', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-store-'));
    const dbPath = path.join(dir, 'control-plane.sqlite');
    const store = openControlPlaneStore(dbPath, {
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

      store.failIdempotency('notion:mastered:t1', {reason: '429'});
      const retryAfterFail = store.beginIdempotency('notion:mastered:t1', 'notion_write');
      assert.equal(retryAfterFail.acquired, true);

      store.commitIdempotency('notion:mastered:t1', {pageId: 'page-99'});
      const replayAfterCommit = store.beginIdempotency('notion:mastered:t1', 'notion_write');
      assert.equal(replayAfterCommit.acquired, false);
      assert.equal(replayAfterCommit.existing?.status, 'COMMITTED');
      assert.deepEqual(replayAfterCommit.existing?.result, {pageId: 'page-99'});

      // Durable compensation queue
      store.enqueueCompensation('notion:done:t1', 'updateToLearnStatus', {topicId: 't1', status: 'Done'}, '429');
      store.enqueueCompensation('notion:done:t1', 'updateToLearnStatus', {topicId: 't1', status: 'Done'}, '503');
      const pending = store.listPendingCompensations();
      assert.equal(pending.length, 1);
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
