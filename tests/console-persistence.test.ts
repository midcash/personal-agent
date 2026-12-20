import {DEFAULT_HARD_PREFERENCES} from '../src/core/schemas.ts';
import {openControlPlaneStore} from '../src/adapters/sqlite-store.ts';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {expect, onTestFinished, test} from 'vitest';
import type {SessionState} from '../src/core/console-contracts.ts';
import {createConsole} from '../src/runtime/console/routes.ts';

function tempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test('Console calendar CRUD: create, edit, lock toggle, version guard, soft delete, and restore with overlap notice', async () => {
  const app = createConsole({env: {}, mode: 'dev', diagnostics: true, log: () => {}});
  onTestFinished(async () => {
    await app.close();
  });

  const createdSession = (await app.inject({method: 'POST', url: '/api/console/sessions', payload: {}})).json<SessionState>();
  const base = `/api/console/sessions/${createdSession.id}/calendar/events`;

  // Create first user event (default locked=true).
  const res1 = await app.inject({
    method: 'POST',
    url: base,
    payload: {title: '深度工作', start: '2026-12-16T09:00:00+08:00', end: '2026-12-16T10:30:00+08:00', description: '写核心代码'},
  });
  expect(res1.statusCode, res1.body).toBe(200);
  const s1 = res1.json<SessionState>();
  expect(s1.calendar.events).toHaveLength(1);
  expect(s1.calendar.events[0]).toMatchObject({title: '深度工作', source: 'user', locked: true, version: 1});
  expect(s1.overlaps).toEqual([]);
  const evId = s1.calendar.events[0].id;

  // Edit title, time, and unlock with matching expectedVersion.
  const res2 = await app.inject({
    method: 'PATCH',
    url: `${base}/${evId}`,
    payload: {
      title: '架构评审',
      start: '2026-12-16T10:00:00+08:00',
      end: '2026-12-16T11:00:00+08:00',
      locked: false,
      expectedVersion: 1,
    },
  });
  expect(res2.statusCode, res2.body).toBe(200);
  const s2 = res2.json<SessionState>();
  expect(s2.calendar.events[0]).toMatchObject({title: '架构评审', locked: false, version: 2});

  // P2-2: Missing expectedVersion must be rejected on PATCH, DELETE, and restore.
  const noVerPatch = await app.inject({
    method: 'PATCH',
    url: `${base}/${evId}`,
    payload: {title: '省略版本号覆盖'},
  });
  expect(noVerPatch.statusCode).toBe(400);

  const noVerDelete = await app.inject({
    method: 'DELETE',
    url: `${base}/${evId}`,
    payload: {},
  });
  expect(noVerDelete.statusCode).toBe(400);

  // Stale expectedVersion returns 409 conflict.
  const stale = await app.inject({
    method: 'PATCH',
    url: `${base}/${evId}`,
    payload: {title: '旧版本覆盖', expectedVersion: 1},
  });
  expect(stale.statusCode).toBe(409);

  // Soft delete moves event to deleted list and frees its slot.
  const delRes = await app.inject({
    method: 'DELETE',
    url: `${base}/${evId}`,
    payload: {expectedVersion: 2},
  });
  expect(delRes.statusCode, delRes.body).toBe(200);
  const s3 = delRes.json<SessionState>();
  expect(s3.calendar.events).toHaveLength(0);
  expect(s3.calendar.deleted).toHaveLength(1);
  expect(s3.calendar.deleted[0].id).toBe(evId);

  const noVerRestore = await app.inject({
    method: 'POST',
    url: `${base}/${evId}/restore`,
    payload: {},
  });
  expect(noVerRestore.statusCode).toBe(400);

  // Add an overlapping event, then restore deleted event -> succeeds and flags overlap.
  const overlapEv = (
    await app.inject({
      method: 'POST',
      url: base,
      payload: {title: '新会议', start: '2026-12-16T10:30:00+08:00', end: '2026-12-16T11:30:00+08:00'},
    })
  ).json<SessionState>().calendar.events[0];

  const restoreRes = await app.inject({
    method: 'POST',
    url: `${base}/${evId}/restore`,
    payload: {expectedVersion: 3},
  });
  expect(restoreRes.statusCode, restoreRes.body).toBe(200);
  const s4 = restoreRes.json<SessionState>();
  expect(s4.calendar.deleted).toHaveLength(0);
  expect(s4.calendar.events.map(e => e.id)).toContain(evId);
  expect(s4.overlaps).toEqual([overlapEv.id]);
});

test('Personal mode recovers full session, messages, plans, preferences, and SQLite calendar across true restarts', async () => {
  const dataDir = tempDir('cm-personal-restart-');

  // Run 1: create events, lock agent event, soft-delete user event, update preferences, then close completely.
  const app1 = createConsole({env: {}, mode: 'personal', dataDir, log: () => {}});
  let sessionId!: string;
  let agentEventId!: string;
  let deletedEventId!: string;
  try {
    const models = (await app1.inject({url: '/api/console/models'})).json<{real: boolean; mode: string}>();
    expect(models.mode).toBe('personal');

    const sessions = (await app1.inject({url: '/api/console/sessions'})).json<{id: string}[]>();
    expect(sessions).toHaveLength(1);
    sessionId = sessions[0].id;

    // Personal mode rejects extra sessions and dev-only endpoints.
    expect((await app1.inject({method: 'POST', url: '/api/console/sessions', payload: {}})).statusCode).toBe(403);
    expect((await app1.inject({method: 'POST', url: `/api/console/sessions/${sessionId}/reset`, payload: {}})).statusCode).toBe(403);
    expect((await app1.inject({method: 'PATCH', url: `/api/console/sessions/${sessionId}/clock`, payload: {change: 30}})).statusCode).toBe(403);
    expect((await app1.inject({method: 'POST', url: `/api/console/sessions/${sessionId}/faults`, payload: {kind: 'lost'}})).statusCode).toBe(403);

    // Concurrent process on same dataDir is blocked by exclusive SQLite lock.
    expect(() => createConsole({env: {}, mode: 'personal', dataDir, log: () => {}})).toThrow(/already in use/i);

    // Propose and confirm an agent schedule.
    const offered = (
      await app1.inject({
        method: 'POST',
        url: `/api/console/sessions/${sessionId}/messages`,
        payload: {eventId: randomUUID(), text: '后天 18:00 前准备演示'},
      })
    ).json<SessionState>();
    expect(offered.status).toBe('offered');
    const plan = offered.plans.at(-1)!;
    const confirmed = (
      await app1.inject({
        method: 'POST',
        url: `/api/console/sessions/${sessionId}/actions`,
        payload: {eventId: randomUUID(), action: 'confirm', proposalId: plan.id, version: plan.version},
      })
    ).json<SessionState>();
    expect(confirmed.status).toBe('done');
    expect(confirmed.calendar.events.length).toBeGreaterThan(0);

    // User locks the first agent-created event.
    agentEventId = confirmed.calendar.events[0].id;
    expect(confirmed.calendar.events[0].locked).toBe(false);
    await app1.inject({
      method: 'PATCH',
      url: `/api/console/sessions/${sessionId}/calendar/events/${agentEventId}`,
      payload: {locked: true, expectedVersion: 1},
    });

    // User creates and soft-deletes a personal event.
    const userState = (
      await app1.inject({
        method: 'POST',
        url: `/api/console/sessions/${sessionId}/calendar/events`,
        payload: {title: '牙医预约', start: '2026-12-20T15:00:00+08:00', end: '2026-12-20T16:00:00+08:00'},
      })
    ).json<SessionState>();
    deletedEventId = userState.calendar.events.find(e => e.title === '牙医预约')!.id;
    await app1.inject({
      method: 'DELETE',
      url: `/api/console/sessions/${sessionId}/calendar/events/${deletedEventId}`,
      payload: {expectedVersion: 1},
    });

    // Simulate a pre-upgrade personal session with explicitly saved limits.
    const historical = openControlPlaneStore(path.join(dataDir,'sessions',sessionId,'control-plane.sqlite'));
    try { historical.saveHardPreferences(DEFAULT_HARD_PREFERENCES); } finally { historical.close(); }
    // Save custom preferences.
    await app1.inject({
      method: 'PATCH',
      url: `/api/console/sessions/${sessionId}/preferences`,
      payload: {quietHours: {start: '22:30', end: '08:00'}, dailyCapMinutes: 150, bufferMinutes: 10, notes: ['偏好持久']},
    });
  } finally {
    await app1.close();
  }

  // Run 2: brand new Console instance on the same dataDir -> verifies true restart recovery.
  const app2 = createConsole({env: {}, mode: 'personal', dataDir, log: () => {}});
  onTestFinished(async () => {
    await app2.close();
  });
  const listAfter = (await app2.inject({url: '/api/console/sessions'})).json<{id: string}[]>();
  expect(listAfter.map(s => s.id)).toEqual([sessionId]);

  const restored = (await app2.inject({url: `/api/console/sessions/${sessionId}`})).json<SessionState>();
  expect(restored.mode).toBe('personal');
  expect(restored.messages).toHaveLength(2);
  expect(restored.status).toBe('done');
  expect(restored.preferences?.dailyCapMinutes).toBe(150);
  expect(restored.soft).toEqual(['偏好持久']);
  expect(restored.calendar.events.find(e => e.id === agentEventId)).toMatchObject({locked: true, version: 2});
  expect(restored.calendar.deleted.map(e => e.id)).toEqual([deletedEventId]);
});

test('Dev mode isolates personal data, persists multiple sessions across restarts, and resets only the targeted session', async () => {
  const root = tempDir('cm-dual-iso-');
  const personalDir = path.join(root, 'personal');
  const devDir = path.join(root, 'dev');

  // Seed personal directory first.
  const personal1 = createConsole({env: {}, mode: 'personal', dataDir: personalDir, log: () => {}});
  let personalSessionId!: string;
  try {
    personalSessionId = (await personal1.inject({url: '/api/console/sessions'})).json<{id: string}[]>()[0].id;
    await personal1.inject({
      method: 'POST',
      url: `/api/console/sessions/${personalSessionId}/calendar/events`,
      payload: {title: '个人重要安排', start: '2026-12-21T09:00:00+08:00', end: '2026-12-21T10:00:00+08:00'},
    });
  } finally {
    await personal1.close();
  }

  // Create two dev sessions, reset one, then restart dev console.
  const dev1 = createConsole({env: {}, mode: 'dev', dataDir: devDir, diagnostics: true, log: () => {}});
  let keepId!: string;
  let replacedId!: string;
  try {
    const sA = (await dev1.inject({method: 'POST', url: '/api/console/sessions', payload: {}})).json<SessionState>();
    const sB = (await dev1.inject({method: 'POST', url: '/api/console/sessions', payload: {}})).json<SessionState>();
    keepId = sA.id;
    await dev1.inject({
      method: 'POST',
      url: `/api/console/sessions/${keepId}/calendar/events`,
      payload: {title: '保留的测试日程', start: '2026-12-21T14:00:00+08:00', end: '2026-12-21T15:00:00+08:00'},
    });
    const resetRes = (await dev1.inject({method: 'POST', url: `/api/console/sessions/${sB.id}/reset`, payload: {}})).json<SessionState>();
    replacedId = resetRes.id;
    expect(replacedId).not.toBe(sB.id);
  } finally {
    await dev1.close();
  }

  // Restart dev console: sA kept with its calendar, sB replaced by replacedId.
  const dev2 = createConsole({env: {}, mode: 'dev', dataDir: devDir, diagnostics: true, log: () => {}});
  onTestFinished(async () => {
    await dev2.close();
  });
  const devList = (await dev2.inject({url: '/api/console/sessions'})).json<{id: string}[]>();
  expect(new Set(devList.map(s => s.id))).toEqual(new Set([keepId, replacedId]));
  const keptState = (await dev2.inject({url: `/api/console/sessions/${keepId}`})).json<SessionState>();
  expect(keptState.calendar.events.map(e => e.title)).toEqual(['保留的测试日程']);

  // Reopen personal console: completely untouched by dev resets.
  const personal2 = createConsole({env: {}, mode: 'personal', dataDir: personalDir, log: () => {}});
  onTestFinished(async () => {
    await personal2.close();
  });
  const personalState = (await personal2.inject({url: `/api/console/sessions/${personalSessionId}`})).json<SessionState>();
  expect(personalState.calendar.events.map(e => e.title)).toEqual(['个人重要安排']);
});

test('Personal mode keeps calendar accessible when API key disappears and allows switching between mock and real model', async () => {
  const dataDir = tempDir('cm-personal-key-resilience-');

  // Step 1 (P1-1): Start with API key -> creates real-model personal session and calendar event.
  const appWithKey = createConsole({
    env: {DEEPSEEK_API_KEY: 'sk-synthetic-test'},
    mode: 'personal',
    dataDir,
    log: () => {},
  });
  let sid!: string;
  try {
    const list = (await appWithKey.inject({url: '/api/console/sessions'})).json<{id: string; model: string}[]>();
    expect(list).toHaveLength(1);
    expect(list[0].model).toBe('flash');
    sid = list[0].id;
    const evRes = await appWithKey.inject({
      method: 'POST',
      url: `/api/console/sessions/${sid}/calendar/events`,
      payload: {title: '不能丢的个人日程', start: '2026-12-22T09:00:00+08:00', end: '2026-12-22T10:00:00+08:00'},
    });
    expect(evRes.statusCode).toBe(200);
  } finally {
    await appWithKey.close();
  }

  // Step 2 (P1-1): Restart WITHOUT API key -> models/sessions/calendar stay 200 and editable; chat returns 503.
  const appNoKey = createConsole({env: {}, mode: 'personal', dataDir, log: () => {}});
  try {
    expect((await appNoKey.inject({url: '/api/console/models'})).statusCode).toBe(200);
    expect((await appNoKey.inject({url: '/api/console/sessions'})).statusCode).toBe(200);
    const stateRes = await appNoKey.inject({url: `/api/console/sessions/${sid}`});
    expect(stateRes.statusCode).toBe(200);
    const degraded = stateRes.json<SessionState>();
    expect(degraded.modelError).toBeTruthy();
    expect(degraded.calendar.events.map(e => e.title)).toEqual(['不能丢的个人日程']);

    // Calendar remains writable even while model host is degraded.
    const addWhileDegraded = await appNoKey.inject({
      method: 'POST',
      url: `/api/console/sessions/${sid}/calendar/events`,
      payload: {title: '无密钥也能建日程', start: '2026-12-22T14:00:00+08:00', end: '2026-12-22T15:00:00+08:00'},
    });
    expect(addWhileDegraded.statusCode).toBe(200);
    expect(addWhileDegraded.json<SessionState>().calendar.events).toHaveLength(2);

    // Chat fails closed with 503 while degraded.
    const chatRes = await appNoKey.inject({
      method: 'POST',
      url: `/api/console/sessions/${sid}/messages`,
      payload: {eventId: randomUUID(), text: '帮我排期'},
    });
    expect(chatRes.statusCode).toBe(503);

    // User can switch to mock right away and keep all personal events.
    const toMock = await appNoKey.inject({
      method: 'PATCH',
      url: `/api/console/sessions/${sid}/model`,
      payload: {model: 'mock'},
    });
    expect(toMock.statusCode, toMock.body).toBe(200);
    const mockState = toMock.json<SessionState>();
    expect(mockState.model).toBe('mock');
    expect(mockState.modelError).toBeUndefined();
    expect(mockState.calendar.events).toHaveLength(2);
  } finally {
    await appNoKey.close();
  }

  // Step 3 (P2-1): Restart with API key restored -> personal session started on mock can switch to flash seamlessly.
  const appRestoredKey = createConsole({
    env: {DEEPSEEK_API_KEY: 'sk-synthetic-test'},
    mode: 'personal',
    dataDir,
    log: () => {},
  });
  onTestFinished(async () => {
    await appRestoredKey.close();
  });
  const toFlash = await appRestoredKey.inject({
    method: 'PATCH',
    url: `/api/console/sessions/${sid}/model`,
    payload: {model: 'flash'},
  });
  expect(toFlash.statusCode, toFlash.body).toBe(200);
  const upgraded = toFlash.json<SessionState>();
  expect(upgraded.model).toBe('flash');
  expect(upgraded.modelError).toBeUndefined();
  expect(upgraded.calendar.events.map(e => e.title)).toEqual(['不能丢的个人日程', '无密钥也能建日程']);
});

test('Dev mode isolates a corrupted persisted session so other sessions still restore cleanly', async () => {
  const dataDir = tempDir('cm-dev-corrupt-iso-');
  let goodId!: string;
  let badId!: string;

  const app1 = createConsole({env: {}, mode: 'dev', dataDir, log: () => {}});
  try {
    const good = (await app1.inject({method: 'POST', url: '/api/console/sessions', payload: {}})).json<SessionState>();
    const bad = (await app1.inject({method: 'POST', url: '/api/console/sessions', payload: {}})).json<SessionState>();
    goodId = good.id;
    badId = bad.id;
    await app1.inject({
      method: 'POST',
      url: `/api/console/sessions/${goodId}/calendar/events`,
      payload: {title: '健康会话日程', start: '2026-12-23T10:00:00+08:00', end: '2026-12-23T11:00:00+08:00'},
    });
  } finally {
    await app1.close();
  }

  // Corrupt only badId's SQLite calendar file on disk.
  fs.writeFileSync(path.join(dataDir, 'sessions', badId, 'calendar.sqlite'), 'NOT_A_VALID_SQLITE_DB', 'utf8');

  const logs: Record<string, unknown>[] = [];
  const app2 = createConsole({env: {}, mode: 'dev', dataDir, log: entry => logs.push(entry)});
  onTestFinished(async () => {
    await app2.close();
  });

  const listRes = await app2.inject({url: '/api/console/sessions'});
  expect(listRes.statusCode).toBe(200);
  expect(listRes.json<{id: string}[]>().map(s => s.id)).toEqual([goodId]);

  const goodState = (await app2.inject({url: `/api/console/sessions/${goodId}`})).json<SessionState>();
  expect(goodState.calendar.events.map(e => e.title)).toEqual(['健康会话日程']);
  expect(logs.some(l => l.operation === 'session_restore_failed' && l.sessionId === badId)).toBe(true);
});

test('saving notes for a fresh personal profile cannot introduce mandatory developer limits',async()=>{
  const app=createConsole({env:{},mode:'personal',log(){}});
  onTestFinished(()=>app.close());
  const root='/api/console/sessions';
  const [{id}]=(await app.inject({url:root})).json<{id:string}[]>();
  const url=root+'/'+id+'/preferences';
  const partial=await app.inject({method:'PATCH',url,payload:{bufferMinutes:10,notes:[]}});
  expect(partial.statusCode).toBe(400);
  const updated=await app.inject({method:'PATCH',url,payload:{notes:['上午适合学习']}});
  expect(updated.statusCode).toBe(200);
  expect(updated.json().preferences).toBeUndefined();
  expect(updated.json().soft).toEqual(['上午适合学习']);
});

test('pending proposal remains confirmable after a restart with missing model credentials',async()=>{
  const dataDir=tempDir('cm-degraded-approval-');
  const root='/api/console/sessions';
  const app=createConsole({mode:'personal',env:{},dataDir,log(){}});
  const [{id}]=(await app.inject({url:root})).json<{id:string}[]>();
  const path=root+'/'+id;
  const pending=(await app.inject({method:'POST',url:path+'/messages',payload:{
    eventId:randomUUID(),text:'明天下午安排一小时阅读'}})).json<SessionState>();
  await app.close();
  const switcher=createConsole({mode:'personal',env:{DEEPSEEK_API_KEY:'fake'},dataDir,log(){}});
  try{
    const switched=await switcher.inject({method:'PATCH',url:path+'/model',payload:{model:'flash'}});
    expect(switched.statusCode).toBe(200);
  }finally{await switcher.close();}
  const degraded=createConsole({mode:'personal',env:{},dataDir,log(){}});
  onTestFinished(()=>degraded.close());
  const approved=(await degraded.inject({method:'POST',url:path+'/actions',payload:{
    eventId:randomUUID(),proposalId:pending.plans[0].id,version:1,action:'confirm'}})).json<SessionState>();
  expect(approved.modelError).toBeTruthy();
  expect(approved.status).toBe('done');
  expect(approved.calendar.events).toHaveLength(1);
  expect(approved.messages.at(-1)?.verified).toBe(1);
});
