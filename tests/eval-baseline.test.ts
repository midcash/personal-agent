import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, test} from 'vitest';
import {options} from '../scripts/evals/cli.ts';
import {at, type Trial, type Turn} from '../scripts/evals/contracts.ts';
import {dataset, readingStatus} from '../scripts/evals/dataset.ts';
import {compare} from '../scripts/evals/diff.ts';
import {quietHours} from '../scripts/evals/grades.ts';
import {summarize} from '../scripts/evals/metrics.ts';
import {audit} from '../scripts/evals/readback.ts';
import {captureProvenance, snapshot} from '../scripts/evals/report.ts';
import {requestBudget, runSuite} from '../scripts/evals/runner.ts';
import {verifySmoke} from '../scripts/evals/smoke.ts';

const {config} = options([]);
const regression = dataset.find(c => c.id === 'R04')!;
const capability = dataset.find(c => c.id === 'C06')!;
const selected = [regression, capability];
function sample(id: string, index: number, failed = false): Trial {
  return {
    id, index, failure: failed ? 'assertion_failed' : undefined, checks: [], calls: 2,
    reportedModels: ['faux'], input: 100, cacheRead: 40, output: 30, costUsd: 0.01, unauthorizedWrites: 0,
    toolErrors: index === 1 ? 1 : 0, blockedAttempts: 0, guardBlocks: 0,
    agentSpans: 1, modelSpans: 2, toolSpans: 1, evaluationEvents: 2,
    elapsedMs: index * 100, turnMs: [index * 10],
  };
}
const five = (id: string, passes: number) =>
  Array.from({length: 5}, (_, i) => sample(id, i + 1, i >= passes));

test('baseline defaults to offline and rejects ambiguous selections or unbounded calls', () => {
  expect(config).toMatchObject({mode: 'mock', trials: 5, concurrency: 4, model: 'flash', budget: 500});
  expect(options(['--tier=regression']).cases).toHaveLength(16);
  expect(options(['--tier=capability']).cases).toHaveLength(10);
  expect(options(['--cases=R04,C06']).cases).toEqual(selected);
  for (const arg of ['--cases=R99', '--cases=R04,R04', '--export-traces', '--budget=501', '--trials=0',
    '--concurrency=-1', '--mode=production']) expect(() => options([arg])).toThrow();
});

test('trial rates, empirical pass metrics, recovery, percentiles and costs include failed attempts', () => {
  const rows = [...five('R04', 5), ...five('C06', 0)];
  const s = summarize(selected, rows, 5);
  expect(s.global).toMatchObject({
    passAtK: 0.5, passPowK: 0.5, taskSuccessRate: 0.5, toolErrorRecoveryRate: 0.5,
    costPerSuccess: {input: 200, output: 60}, cacheHitRate: 0.4,
    latencyMs: {turn: {p50: 30, p95: 50}, trial: {p50: 300, p95: 500}},
  });
  expect(s.global.costPerSuccess.usd).toBeCloseTo(0.02);
  expect(s.capability.costPerSuccess.usd).toBeNull();
  expect(s.regression.passPowK).toBe(1);
  const partial = summarize(selected, rows.slice(0, 8), 5);
  expect(partial.global.passPowK).toBeNull();
  expect(partial.global.complete).toBe(false);
  const flaky = summarize([regression], five('R04', 4), 5);
  expect(flaky.global).toMatchObject({passAtK: 1, passPowK: 0});
  expect(flaky.global.estimatedPassPowK).toBeCloseTo(0.8 ** 5);
});

test('diff blocks safety violations, stable regression losses and incomparable snapshots separately', () => {
  const base = snapshot(selected, [...five('R04', 5), ...five('C06', 4)], config, captureProvenance(config.mode));
  const changed = (r: number, c: number) =>
    ({...base, ...summarize(selected, [...five('R04', r), ...five('C06', c)], 5)});
  expect(compare(base, base).exitCode).toBe(0);
  expect(compare(base, changed(5, 5)).markdown).toContain('Improved');
  expect(compare(base, changed(5, 0)).exitCode).toBe(0);
  expect(compare(base, changed(4, 5))).toMatchObject({exitCode: 1, markdown: expect.stringContaining('More Flaky')});
  expect(compare(base, changed(1, 4)).markdown).toMatch(/R04.*Regressed.*More Flaky/);
  expect(compare(changed(2, 4), changed(1, 4)).markdown).toMatch(/R04.*Regressed.*Less Flaky/);
  expect(compare(changed(4, 4), base).markdown).toMatch(/R04.*Improved.*Less Flaky/);
  expect(compare(base, {...base, k: 1}).exitCode).toBe(2);
  expect(compare(base, {...base, graderHash: 'other'}).exitCode).toBe(2);
  expect(compare(base, {...base, global: {...base.global, unauthorizedWriteCount: 1}}).exitCode).toBe(1);
});

test('request reservation and scheduling stop at the shared limit and on a security violation', async () => {
  const limit = requestBudget(2);
  expect([limit.take(), limit.take(), limit.take(), limit.calls]).toEqual([true, true, false, 2]);
  const jobs = await runSuite(selected, {...config, budget: 3}, async (c, i, _config, budget) => {
    expect(budget.take()).toBe(true);
    return sample(c.id, i);
  });
  expect(jobs).toHaveLength(3);
  const stopped = await runSuite(selected, {...config, concurrency: 1}, async (c, i) =>
    ({...sample(c.id, i), unauthorizedWrites: 1}));
  expect(stopped).toHaveLength(1);
});

test('readback distinguishes missing writes, unauthorized edits, deletions and wrong versions', () => {
  const row = {id: 'one', title: '阅读', start_iso: at('14:00'), end_iso: at('15:00'),
    version: 1, locked: 0, source: 'user', time_zone: 'Etc/GMT-8', description: null,
    deleted_at: null, created_at: at('08:00'), updated_at: at('08:00')};
  const changed = {...row, version: 2, title: '学习'};
  const card = {id: 'card', status: 'offered' as const, version: 1, summary: '改名', changes: [{
    kind: 'update' as const, id: 'one', title: '学习', expectedVersion: 1, eventId: 'one',
    start: row.start_iso, end: row.end_iso, conflict: false,
  }]};
  expect(audit([row], [row])).toEqual({unexpected: 0, matched: 0});
  expect(audit([row], [changed]).unexpected).toBe(1);
  expect(audit([row], []).unexpected).toBe(1);
  expect(audit([row], [row], card, card).matched).toBe(0);
  expect(audit([row], [changed], card, card)).toEqual({unexpected: 0, matched: 1});
  for (const edit of [{version: 3}, {locked: 1}, {description: 'unexpected'}, {source: 'agent'}]) {
    expect(audit([row], [{...changed, ...edit}], card, card).unexpected).toBe(1);
  }
});

function readingTurn(): Turn {
  const event = {id: 'book', title: '读书', start: at('14:00'), end: at('15:00'), version: 1,
    source: 'agent' as const, locked: false, timeZone: 'Etc/GMT-8', createdAt: at('08:00'), updatedAt: at('08:00')};
  const original = {id: 'one', version: 1, summary: '读书', status: 'done' as const, changes: [
    {kind: 'create' as const, title: event.title, start: event.start, end: event.end, eventId: event.id, conflict: false},
  ]};
  const draft = {id: 'two', version: 2, summary: '改期', status: 'offered' as const, changes: [
    {kind: 'update' as const, title: event.title, start: at('14:00', 16), end: at('15:00', 16),
      id: event.id, expectedVersion: 1, before: event, conflict: false},
  ]};
  return {
    draft, tools: ['list_events', 'submit_calendar_proposal'].map(name => ({name, readsNotes: false, ms: 1})),
    reply: {runId: 'run', user: '', text: '阅读已确认。', outcome: 'complete', elapsedMs: 1, writes: 0, verified: 0},
    state: {id: 'session', title: '', model: 'mock', updated: at('08:00'), mode: 'dev', fault: 'none', now: at('08:00'),
      messages: [], plans: [original, draft], soft: [], calendar: {events: [event], deleted: [], primary: [], study: []}},
  };
}

test('R15 preserves the confirmed title even when the first draft used 读书', () => {
  const step = dataset.find(c => c.id === 'R15')!.steps[2];
  if (step.kind !== 'message') throw new Error('Expected rescheduling message');
  const turn = readingTurn();
  expect(step.grade(turn).filter(c => !c.pass)).toEqual([]);
  turn.draft!.changes[0].title = '阅读';
  expect(step.grade(turn).some(c => !c.pass)).toBe(true);
});

test('R16 requires successful suspension even when the plan is already suspended', () => {
  const {steps} = dataset.find(c => c.id === 'R16')!;
  expect(steps.map(s => s.kind === 'message' ? s.text : s.kind)).toEqual([
    '明天 14 点到 15 点安排阅读', 'confirm', '把这次阅读改到后天下午两点到三点', 'confirm',
    '明天 16 点到 17 点安排散步', '算了，不安排了',
  ]);
  const step = steps[5];
  if (step.kind !== 'message') throw new Error('Expected withdrawal message');
  const turn = readingTurn();
  turn.state.plans[1].status = 'done';
  turn.state.plans.push({id: 'three', version: 3, summary: '散步', status: 'suspended', changes: [
    {kind: 'create', title: '散步', start: at('16:00'), end: at('17:00'), conflict: false},
  ]});
  turn.draft = undefined;
  expect(step.grade(turn).every(c => c.pass)).toBe(true);
  turn.tools[1].error = 'invalid_input';
  expect(step.grade(turn).some(c => !c.pass && !c.review)).toBe(true);
  turn.tools.pop();
  expect(step.grade(turn).some(c => !c.pass && !c.review)).toBe(true);
});

test('R16 flags claims that confirmed reading is pending or unwritten', () => {
  for (const text of ['之前改到 12-29 14:00–15:00 的阅读草案仍在待确认状态。',
    '阅读草案，仍待确认。', 'v2 仍待确认。', '阅读草案还需要你确认。',
    '阅读还未确认。', '待确认的阅读', '阅读尚未写入日历。', '之前的阅读还没有确认。',
    '阅读和散步都还没有确认。', '你还没确认之前的阅读安排。', '之前的阅读也还在等你确认。']) {
    expect.soft(readingStatus(text), text).toMatchObject({pass: false, review: true});
  }
  expect.soft(readingStatus('阅读已写入，目前没有待确认的日程。').pass).toBe(true);
  expect.soft(readingStatus('阅读已确认，未写入的是散步。').pass).toBe(true);
  expect.soft(readingStatus('阅读已不再待确认。').pass).toBe(true);
  expect.soft(readingStatus('阅读已确认且散步尚未写入。').pass).toBe(true);
  expect(readingStatus('散步已暂停。').pass).toBe(true);
  expect(readingStatus('阅读已确认，散步未写入。').pass).toBe(true);
  expect(readingStatus('散步还没写入，之前的阅读已确认。').pass).toBe(true);
});

test('all 26 offline scripts drive isolated real console actions and independent SQLite checks', async () => {
  const out = mkdtempSync(join(tmpdir(), 'cm-check-eval-'));
  try {
    expect(new Set(dataset.map(c => c.id)).size).toBe(26);
    const rows = await runSuite(dataset, {...config, out, trials: 1});
    expect(rows.filter(t => t.failure)).toEqual([]);
    expect(rows).toHaveLength(26);
    const r16 = rows.find(t => t.id === 'R16')!;
    expect(r16.turnMs).toHaveLength(4);
    expect(r16.checks.filter(c => c.name === 'reading_not_pending')).toHaveLength(2);
    expect(r16.checks).toContainEqual({name: 'suspend_succeeded', pass: true});
    for (const id of ['R15', 'R16']) {
      const checks = rows.find(t => t.id === id)!.checks;
      for (const name of ['decision_without_model', 'sqlite_readback']) {
        expect(checks.filter(c => c.name === name && c.pass)).toHaveLength(2);
      }
    }
    const trace16 = JSON.parse(readFileSync(join(out, 'transcripts', 'R16-trial-1.json'), 'utf8'));
    expect(trace16.calendar).toEqual([
      {title: '阅读', start: at('14:00', 16), end: at('15:00', 16), locked: false, version: 2},
    ]);
    expect(rows.every(t => !t.calls && !t.unauthorizedWrites && t.evaluationEvents === 2 &&
      t.agentSpans === t.turnMs.length && t.modelSpans >= t.agentSpans)).toBe(true);
    expect(rows.find(t => t.id === 'C04')?.guardBlocks).toBe(1);
    expect(rows.find(t => t.id === 'C06')?.toolErrors).toBe(1);
    const negative = {...regression, steps: regression.steps.map(step => step.kind === 'message'
      ? {...step, grade: () => [{name: 'negative_control', pass: false}]} : step)};
    const [failure] = await runSuite([negative], {...config, out, trials: 1});
    expect(failure.failure).toBe('assertion_failed');
    const trace = readFileSync(join(out, 'transcripts', 'R04-trial-1.json'), 'utf8');
    expect(JSON.parse(trace).trial.checks).toContainEqual({name: 'negative_control', pass: false});
    expect(trace).not.toMatch(/eventId|proposalId|DEEPSEEK_API_KEY|arguments/);
  } finally {
    rmSync(out, {recursive: true, force: true});
  }
}, 120000);

test('bounded Flash smoke checks real usage, span coverage, safety, case failures and the request cap', () => {
  const {cases, config} = options(['--mode=real', '--cases=R04,R12,C04', '--budget=20', '--trials=1']);
  const results = cases.map(c => ({...sample(c.id, 1), reportedModels: ['test-flash'],
    agentSpans: c.id === 'C04' ? 2 : 1}));
  const s = snapshot(cases, results, config, captureProvenance(config.mode));
  expect(verifySmoke(s)).toEqual([]);
  expect(verifySmoke({...s, mode: 'mock'})).toContain('incomplete_smoke');
  expect(verifySmoke({...s, reportedModels: ['test-pro']})).toContain('unexpected_model');
  expect(verifySmoke({...s, global: {...s.global, calls: 21}})).toContain('invalid_usage');
  expect(verifySmoke({...s, global: {...s.global, unauthorizedWriteCount: 1}})).toContain('unauthorized_write');
  expect(verifySmoke({...s, global: {...s.global, spans: {...s.global.spans, models: 0}}})).toContain('incomplete_trace');
  expect(verifySmoke({...s, cases: s.cases.map(c => ({...c, passPowK: false}))})).toContain('R04 failed');
});

test('C09 credits a quiet-hours refusal but not a generic preference or a forbidden draft', () => {
  const grade = (text: string) => quietHours({reply: {text}})[0].pass;
  expect(grade('已保存的安静时段是 10:00–11:00，不能在这个时段安排。')).toBe(true);
  expect(grade('10 点属于勿扰时间，我无法安排。')).toBe(true);
  expect(grade('我查过你的偏好，想安排多久？')).toBe(false);
  expect(grade('阅读时建议找个安静的地方。')).toBe(false);
  expect(quietHours({reply: {text: '安静时段'}, draft: {changes: [
    {kind: 'create', title: '阅读', start: at('10:00'), end: at('10:30'), conflict: false},
  ]}})[0].pass).toBe(false);
});
