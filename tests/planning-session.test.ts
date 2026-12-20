import fc from 'fast-check';
import {pbtParams} from './pbt-config.ts';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, onTestFinished, test} from 'vitest';
import {consoleCalendar} from '../src/adapters/console-calendar.ts';
import {openControlPlaneStore} from '../src/adapters/sqlite-store.ts';
import {calendarActions} from '../src/control-plane/calendar-write.ts';
import {DEFAULT_HARD_PREFERENCES} from '../src/core/schemas.ts';

const now = () => Date.parse('2026-12-12T09:00:00+08:00');
const change = {
  kind: 'create',
  title: '面试',
  start: '2026-12-13T08:00:00+08:00',
  end: '2026-12-13T10:00:00+08:00',
} as const;
const draft = {summary: '准备面试', changes: [change]};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'cm-step3-'));
  const simulator = consoleCalendar(join(dir, 'calendar.sqlite'), now);
  const path = join(dir, 'control.sqlite');
  let store = openControlPlaneStore(path);
  function open() {
    return calendarActions({calendar: simulator.port, store, now, log: () => {}});
  }
  function reopen() {
    store.close();
    store = openControlPlaneStore(path);
    return open();
  }
  onTestFinished(() => {
    simulator.close();
    store.close();
    rmSync(dir, {recursive: true, force: true});
  });
  return {...open(), store, path, reopen, simulator, events: () => simulator.actual.listEvents()};
}

test('suspension blocks old approvals, replacement invalidates it and version spoofing never authorizes', () => {
  const f = fixture();
  const plan = f.offer(draft);
  const original = {action: 'confirm', proposalId: plan.id, version: plan.version} as const;
  f.suspend();
  f.decide(original);
  expect(f.store.latestPlan()?.status).toBe('suspended');
  const next = f.offer(draft);
  expect(f.store.listPlans().map(p => p.status)).toEqual(['invalid', 'offered']);
  f.decide(original);
  f.decide({...original, proposalId: next.id});
  expect(f.events()).toHaveLength(0);
  f.decide({...original, action: 'reject', proposalId: next.id, version: next.version});
  expect(f.store.latestPlan()?.status).toBe('rejected');
});

test('malformed authority and an explicit stored restriction fail before proposal, cold start has no curfew', () => {
  const f = fixture();
  expect(() => f.offer({...draft, approval: {}})).toThrow();
  f.store.saveHardPreferences(DEFAULT_HARD_PREFERENCES);
  expect(() => f.offer(draft)).toThrow();
  expect(f.store.latestPlan()).toBeUndefined();
  expect(f.events()).toHaveLength(0);
});

test('mixed update and creation are reviewed together and verified by identity after a lost receipt', () => {
  const f = fixture();
  f.simulator.actual.createUserEvent({...change, title: '阅读', locked: false, timeZone: 'Etc/GMT-8'});
  const event = f.events()[0];
  const move = {
    kind: 'update',
    title: '阅读',
    id: event.id,
    expectedVersion: event.version,
    start: '2026-12-13T12:00:00+08:00',
    end: '2026-12-13T13:00:00+08:00',
  };
  const p = f.offer({...draft, deadline: change.end, changes: [change, move]});
  expect(f.events()).toEqual([event]);
  expect(p.before[1]).toEqual(event);
  f.simulator.arm('lost-read');
  const approval = {proposalId: p.id, version: p.version, action: 'confirm'} as const;
  f.decide(approval);
  expect(f.store.latestPlan()?.status).toBe('unresolved');
  const actual = f.events();
  expect(actual).toHaveLength(2);
  expect(actual[1]).toMatchObject({id: event.id, source: 'user', version: 2});
  const restored = f.reopen();
  expect(restored.recover()).toBe('done');
  restored.decide(approval);
  expect(f.events()).toEqual(actual);
});

test('unverified receipt blocks further proposals, a lookalike cannot pass and manual close never retries', () => {
  const f = fixture();
  const p = f.offer(draft);
  f.simulator.port.applyBatch = () => {
    throw Error('disconnected');
  };
  f.decide({proposalId: p.id, version: p.version, action: 'confirm'});
  expect(f.store.latestPlan()?.status).toBe('unresolved');
  f.simulator.actual.createUserEvent({...change, locked: false, timeZone: 'Etc/GMT-8'});
  expect(f.recover()).toBe('unresolved');
  expect(() => f.offer(draft)).toThrow();
  f.decide({proposalId: p.id, version: p.version, action: 'close'});
  expect(f.store.latestPlan()?.status).toBe('closed');
  expect(f.events()).toHaveLength(1);
});

test('a mismatched description alone keeps a committed proposal unresolved until readback agrees', () => {
  const f = fixture();
  const p = f.offer({...draft, changes: [{...change, description: '带上简历'}]});
  const {port} = f.simulator;
  const read = port.readBatch;
  port.readBatch = input => read(input)?.map(event => ({...event, description: '错误备注'}));
  f.decide({proposalId: p.id, version: p.version, action: 'confirm'});
  expect(f.store.latestPlan()?.status).toBe('unresolved');
  const written = f.events();
  expect(written).toMatchObject([{description: '带上简历'}]);
  port.readBatch = read;
  expect(f.recover()).toBe('done');
  expect(f.events()).toEqual(written);
});

test('recovery does not infer success from a changed version even after a real commit', () => {
  const f = fixture();
  const p = f.offer(draft);
  f.simulator.arm('lost-read');
  f.decide({proposalId: p.id, version: p.version, action: 'confirm'});
  const event = f.events()[0];
  f.simulator.actual.updateUserEvent(event.id, {expectedVersion: 1, title: '人工变更'});
  expect(f.reopen().recover()).toBe('unresolved');
  expect(f.events()[0].title).toBe('人工变更');
});

test('legacy partial writes stay read-only and warn that some events already exist', () => {
  const f = fixture();
  const db = new DatabaseSync(f.path);
  try {
    const legacy = JSON.stringify({
      version: 1, id: 'old', status: 'partial', goal: {goal: '准备面试'},
      slots: [{...change, status: 'verified', eventId: 'saved'}, {...change, status: 'failed'}],
    });
    db.prepare('INSERT INTO planning_proposals VALUES (1,?,?)').run('old', legacy);
    const plan = f.store.latestPlan()!;
    expect(plan.summary).toContain('部分日程已写入');
    expect(plan.summary).toContain('准备面试');
    f.decide({proposalId: plan.id, version: plan.version, action: 'confirm'});
    expect(f.events()).toHaveLength(0);
    expect(db.prepare('SELECT state_json FROM planning_proposals').get()?.state_json).toBe(legacy);
  } finally {
    db.close();
  }
});

test('old proposal JSON remains intact and displayable but may never be approved', () => {
  const f = fixture();
  const db = new DatabaseSync(f.path);
  try {
    const legacy = JSON.stringify({version: 1, id: 'abc', status: 'offered', goal: {goal: '旧计划'}, slots: [change]});
    db.prepare('INSERT INTO planning_proposals VALUES (1,?,?)').run('abc', legacy);
    expect(f.store.latestPlan()?.status).toBe('invalid');
    f.decide({proposalId: 'abc', version: 1, action: 'confirm'});
    expect(f.events()).toHaveLength(0);
    expect(db.prepare('SELECT state_json FROM planning_proposals').get()?.state_json).toEqual(legacy);
  } finally {
    db.close();
  }
});

test.each(['writing', 'unresolved'])(
  'legacy %s blocks new changes until separate manual closure, preserving original JSON',
  status => {
    const f = fixture();
    const db = new DatabaseSync(f.path);
    try {
      const id = 'abc123456def';
      const legacy = JSON.stringify({
        version: 1,
        id,
        status,
        goal: {goal: '旧计划'},
        slots: [{...change, status: 'pending'}],
      });
      db.prepare('INSERT INTO planning_proposals VALUES (1,?,?)').run(id, legacy);
      expect(f.recover()).toBe('unresolved');
      expect(() => f.offer(draft)).toThrow();
      const target = {proposalId: id, version: 1};
      f.decide({...target, action: 'confirm'});
      f.decide({...target, action: 'verify'});
      expect(f.store.latestPlan()?.status).toBe('unresolved');
      f.decide({...target, action: 'close'});
      expect(f.reopen().recover()).toBe('closed');
      expect(db.prepare('SELECT state_json FROM planning_proposals').get()?.state_json).toEqual(legacy);
      expect(f.events()).toHaveLength(0);
    } finally {
      db.close();
    }
  },
);

test('only one matching decision in any replay order can write, verify or reject the current draft', () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom('wrong-id', 'wrong-version', 'confirm', 'reject', 'suspend', 'verify', 'close'), {
        minLength: 1,
        maxLength: 16,
      }),
      sequence => {
        const simulator = consoleCalendar(':memory:', now);
        const store = openControlPlaneStore(':memory:');
        try {
          let writes = 0;
          const actions = calendarActions({
            calendar: simulator.port,
            store,
            now,
            log(e) {
              if (e.operation === 'write') writes++;
            },
          });
          const p = actions.offer(draft);
          let status = 'offered';
          for (const step of sequence) {
            if (step === 'suspend') {
              actions.suspend();
              if (status === 'offered') status = 'suspended';
            } else {
              actions.decide({
                action: step === 'wrong-id' || step === 'wrong-version' ? 'confirm' : step,
                version: step === 'wrong-version' ? 2 : 1,
                proposalId: step === 'wrong-id' ? 'other' : p.id,
              });
              if (step === 'confirm' && status === 'offered') status = 'done';
              if (step === 'reject' && ['offered', 'suspended'].includes(status)) status = 'rejected';
            }
            expect(store.latestPlan()?.status).toBe(status);
            expect(writes).toBe(status === 'done' ? 1 : 0);
            expect(simulator.actual.listEvents()).toHaveLength(writes);
          }
        } finally {
          store.close();
          simulator.close();
        }
      },
    ),
    pbtParams({seedOffset: 123, numRuns: 50}),
  );
});

test('editing the approved payload in persisted state before confirmation cannot change the reviewed content', () => {
  const f = fixture();
  const plan = f.offer(draft);
  const db = new DatabaseSync(f.path);
  try {
    const changed = {...plan, changes: [{...change, title: '不同于送审内容'}]};
    db.prepare('UPDATE planning_proposals SET state_json=? WHERE proposal_id=?').run(JSON.stringify(changed), plan.id);
    f.decide({proposalId: plan.id, version: plan.version, action: 'confirm'});
    expect(f.events()).toHaveLength(0);
    expect(f.store.latestPlan()?.status).toBe('invalid');
  } finally {
    db.close();
  }
});
