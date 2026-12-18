import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {describe, onTestFinished, test} from 'vitest';
import {DEFAULT_HARD_PREFERENCES} from '../src/core/schemas.ts';
import {openControlPlaneStore} from '../src/adapters/sqlite-store.ts';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-store-'));
  onTestFinished(() => fs.rmSync(dir, {recursive: true, force: true}));
  return path.join(dir, 'control-plane.sqlite');
}

// Tables that earlier versions created but no code uses any more.
const RETIRED = ['compensation_queue', 'durable_alarms', 'idempotency_ledger', 'preference_proposals'];
const tables = (db: DatabaseSync) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  .map(row => String(row.name)).filter(name => !name.startsWith('sqlite_')).sort();

describe('ControlPlaneStore (SQLite dedup and preferences)', () => {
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

  test('Feishu event dedup and hard preferences survive reopening the store', () => {
    const dbPath = tempDb();
    let store = openControlPlaneStore(dbPath, {now: () => Date.parse('2026-12-12T09:00:00+08:00')});
    try {
      assert.equal(store.recordInboundEventOnce('feishu-ev-1'), true);
      assert.equal(store.recordInboundEventOnce('feishu-ev-1'), false);
      assert.equal(store.recordInboundEventOnce('feishu-ev-2'), true);
      assert.deepEqual(store.getHardPreferences(), DEFAULT_HARD_PREFERENCES);
      assert.equal(store.saveHardPreferences({...DEFAULT_HARD_PREFERENCES, dailyCapMinutes: 150}).dailyCapMinutes, 150);
      store.close();
      store = openControlPlaneStore(dbPath);
      assert.equal(store.recordInboundEventOnce('feishu-ev-2'), false);
      assert.equal(store.getHardPreferences().dailyCapMinutes, 150);
    } finally {
      store.close();
    }
  });

  test('a new store skips retired tables, and an older store keeps them, their rows and its dedup records', () => {
    const fresh = tempDb();
    openControlPlaneStore(fresh).close();
    let db = new DatabaseSync(fresh);
    try {
      assert.deepEqual(tables(db), ['feishu_event_dedup', 'planning_proposals', 'planning_replay', 'schema_meta', 'user_preferences']);
    } finally {
      db.close();
    }

    const older = tempDb();
    db = new DatabaseSync(older);
    try {
      db.exec(`CREATE TABLE feishu_event_dedup (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, received_at TEXT NOT NULL)`);
      db.prepare('INSERT INTO feishu_event_dedup (event_id, received_at) VALUES (?, ?)').run('old-event', '2026-12-01T09:00:00+08:00');
      for (const name of RETIRED) {
        db.exec(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)`);
        db.prepare(`INSERT INTO ${name} (payload) VALUES (?)`).run('kept');
      }
    } finally {
      db.close();
    }
    const store = openControlPlaneStore(older);
    try {
      assert.equal(store.recordInboundEventOnce('old-event'), false);
      assert.equal(store.recordInboundEventOnce('new-event'), true);
      store.setMeta('mode', 'offline');
    } finally {
      store.close();
    }
    db = new DatabaseSync(older);
    try {
      for (const name of RETIRED) {
        assert.deepEqual(db.prepare(`SELECT payload FROM ${name}`).all().map(row => row.payload), ['kept']);
      }
      assert.ok(RETIRED.every(name => tables(db).includes(name)));
    } finally {
      db.close();
    }
  });
});
