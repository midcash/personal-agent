import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {loadEnv} from '../src/core/env.ts';
import {openLocalCalendar} from '../src/adapters/local-calendar.ts';
import {createPlanningSession} from '../src/control-plane/planning-session.ts';
import type {PlanningReply} from '../src/core/planning-channel.ts';
import {startChronoMindHost} from '../src/runtime/host.ts';

// Opt-in. Two synthetic owner messages to DeepSeek. The calendar stays in memory. No channel is connected.
loadEnv();
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-goal-'));
const nowFile = '2026-12-14T08:00:00+08:00';
try {
  const host = await startChronoMindHost({mode: 'deepseek', port: 0, data, nowFile},
    {modelOptions: {boundedPlanning: true}, telemetryMode: 'memory'});
  try {
    const localCalendar = openLocalCalendar(path.join(data, 'calendar.sqlite'), {now: host.now});
    const calendar = localCalendar.asPlanningPort();
    try {
    const replies: PlanningReply[] = [];
    const session = createPlanningSession({...host, calendar, owner: 'fixture', respond: async reply => replies.push(reply)});
    const send = (eventId: string, text: string) => session.receive({kind: 'text', senderId: 'fixture', eventId, text});
    const lastText = () => {
      const reply = replies.at(-1);
      return reply?.kind === 'text' ? reply.text : undefined;
    };
    const events = () => calendar.listStudyEvents({startIso: nowFile, endIso: '2026-12-15T18:00:00+08:00'});
    await send('1', '请安排准备工具调用演示。我喜欢先看术语表，23:00 到 08:30 勿扰。');
    assert.ok(lastText()?.includes('请补充信息'), 'Expected deadline clarification');
    assert.equal(host.store.latestPlan(), undefined);
    await send('2', '明天 18:00 截止，我从零开始。请安排两个各 30 分钟的任务，先整理术语表，再调试一次工具调用。');
    const plan = host.store.latestPlan();
    assert.ok(plan && plan.status === 'offered', 'Expected proposal for synthetic case, got ' +
      (lastText() ?? 'no reply'));
    assert.deepEqual(replies.at(-1), {kind: 'proposal', plan, reason: ''});
    assert.match(plan.deadline, /^2026-12-15T18:00/);
    assert.equal(plan.slots.length, 2);
    assert.ok(plan.slots.every(s => s.minutes === 30));
    assert.match(plan.slots[0].title + plan.slots[0].output, /术语/);
    assert.equal((await events()).length, 0);
    await send('3', '确认 ' + plan.id);
    assert.equal(host.store.latestPlan()?.status, 'done');
    assert.equal((await events()).length, 2);
    assert.equal(host.counts.model, 2);
    assert.equal(host.telemetry.getFinishedSpans().filter(s => s.attributes['gen_ai.request.model']).length, 2);
    console.log('GOAL-01 PREF-01 CAL-01: clarified, proposed, confirmed and verified on local SQLite calendar');
    } finally {
      localCalendar.close();
    }
  } finally {
    console.log(JSON.stringify({model: host.fastModel.modelId, calls: host.counts.model,
      operations: host.store.readReplay().map(e => e.operation === 'error' ? e.outcome : e.operation)}));
    await host.close();
  }
} finally {
  fs.rmSync(data, {recursive: true, force: true});
}
