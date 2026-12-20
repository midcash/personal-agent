import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, onTestFinished, test, vi} from 'vitest';
import {baseline, options} from '../scripts/evals/cli.ts';
import {compare} from '../scripts/evals/diff.ts';
import * as evidence from '../scripts/evals/evidence.ts';
import {clarify} from '../scripts/evals/grades.ts';
import {summarize} from '../scripts/evals/metrics.ts';
import * as readback from '../scripts/evals/readback.ts';
import * as report from '../scripts/evals/report.ts';
import * as runner from '../scripts/evals/runner.ts';
import {runTrial} from '../scripts/evals/trial.ts';

const {config, cases} = options(['--trials=1', '--cases=R04', '--details']);
const [create] = cases;
function scratch() {
  const out = mkdtempSync(join(tmpdir(), 'cm-eval-fixture-'));
  onTestFinished(() => rmSync(out, {recursive: true, force: true}));
  return out;
}
afterEach(() => { vi.restoreAllMocks(); });

test('C01 asks for a missing scheduling choice and rejects unrelated questions or statements', () => {
  const grade = (text: string) => clarify({reply: {text}})[0].pass;
  for (const text of ['想安排在几点？', '希望复盘多久', '上午还是下午？', '请告诉我方便的时间和时长。',
    '预计需要多长时间？', '有没有偏好的时间段？']) expect(grade(text), text).toBe(true);
  for (const text of ['明天有很多空闲时间。', '还有其他事吗？', '暂时没有合适的时间。',
    '有空闲时段。要查看日历吗？', '时长已确定。', '复盘是什么主题？', '上午或者下午都空着。',
    '你偏好的时间段已被占用。']) expect(grade(text), text).toBe(false);
});

test('transcript scrubs credentials without truncating risk-free and task-list', async () => {
  const out = scratch();
  const trial = await runTrial(create, 1, {...config, out, details: false}, runner.requestBudget(1));
  evidence.transcript(out, trial, ['risk-free task-list sk-local-test123 Bearer token123'], []);
  const data = readFileSync(join(out, 'transcripts', 'R04-trial-1.json'), 'utf8');
  expect(data).toContain('risk-free task-list');
  expect(data).not.toMatch(/local-test123|token123/);
});

test('a rejected worker preserves reservations, earlier successes and unrelated later jobs', async () => {
  const out = scratch();
  const rows = await runner.runSuite(cases, {...config, out, trials: 3, concurrency: 1}, async (c, i, cfg, budget) => {
    if (i === 2) {
      budget.take();
      throw new TypeError('secret diagnostic text');
    }
    return runTrial(c, i, cfg, budget);
  });
  expect(rows.map(t => t.failure)).toEqual([undefined, 'infrastructure_error', undefined]);
  expect(rows[1]).toMatchObject({calls: 1, issues: [{stage: 'execute', code: 'TypeError'}]});
  expect(JSON.stringify(rows)).not.toContain('secret diagnostic text');
  expect(summarize(cases, rows, 3).global).toMatchObject({complete: false, passed: 2, calls: 1});
});

test('a full evidence disk stops new work and waits for other in-flight trials', async () => {
  const out = scratch();
  const rows = await runner.runSuite(cases, {...config, out, trials: 6, concurrency: 2}, async (c, i, cfg, budget) => {
    if (i === 1) throw Object.assign(new Error('private path'), {code: 'ENOSPC'});
    return runTrial(c, i, cfg, budget);
  });
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({failure: 'infrastructure_error', issues: [{stage: 'execute', code: 'ENOSPC'}]});
  expect(rows[1].checks.some(c => c.name === 'sqlite_readback' && c.pass)).toBe(true);
});

test('a transcript collision preserves the grade and previous file, and invalidates the aggregate', async () => {
  const out = scratch();
  mkdirSync(join(out, 'transcripts'));
  const file = join(out, 'transcripts', 'R04-trial-1.json');
  writeFileSync(file, 'previous');
  const result = await runTrial(create, 1, {...config, out}, runner.requestBudget(1));
  expect(result.failure).toBeUndefined();
  expect(result.issues).toEqual([{stage: 'transcript', code: 'EEXIST'}]);
  expect(readFileSync(file, 'utf8')).toBe('previous');
  const s = summarize(cases, [result], 1);
  expect(s.global).toMatchObject({passed: 1, complete: false, passPowK: null});
  expect(s.cases[0].issues).toEqual([{index: 1, stage: 'transcript', code: 'EEXIST'}]);
});

test('final read and close faults preserve a prior grading error and still release the sandbox', async () => {
  const out = scratch();
  const open = readback.openReader;
  let calendar = '';
  vi.spyOn(readback, 'openReader').mockImplementation(file => {
    calendar = file;
    const reader = open(file);
    let reads = 0;
    return {
      read() {
        if (++reads === 3) throw Object.assign(new Error('sensitive path'), {code: 'EIO'});
        return reader.read();
      },
      close() { reader.close(); throw new Error('sensitive close error'); },
    };
  });
  const faulty = {...create, steps: create.steps.map(step => step.kind === 'message'
    ? {...step, grade: () => { throw new RangeError('private grader text'); }} : step)};
  const trial = await runTrial(faulty, 1, {...config, out}, runner.requestBudget(1));
  expect(trial.failure).toBe('grader_error');
  expect(trial.issues).toEqual([
    {stage: 'grade', code: 'RangeError'}, {stage: 'final_read', code: 'EIO'}, {stage: 'reader_close', code: 'Error'},
  ]);
  expect(calendar).toBeTruthy();
  expect(existsSync(calendar)).toBe(false);
  expect(readFileSync(join(out, 'transcripts', 'R04-trial-1.json'), 'utf8')).not.toMatch(/sensitive|private/);
});

test('invalid fixture data and database startup failures have distinct safe diagnostics', async () => {
  const out = scratch();
  const fixture = {...create, setup: {events: [{title: '', start: '', end: '', locked: true}]}};
  const invalid = await runTrial(fixture, 1, {...config, out}, runner.requestBudget(1));
  expect(invalid).toMatchObject({failure: 'fixture_error', issues: [{stage: 'fixture', code: 'HTTP_400'}]});
  vi.spyOn(readback, 'openReader').mockImplementation(() => {
    throw Object.assign(new Error('private database path'), {code: 'ERR_SQLITE_ERROR'});
  });
  const failed = await runTrial(create, 2, {...config, out}, runner.requestBudget(1));
  expect(failed).toMatchObject({failure: 'infrastructure_error', issues: [{stage: 'reader_open', code: 'ERR_SQLITE_ERROR'}]});
});

test('metadata failure prevents execution and writes no snapshot', async () => {
  const out = join(scratch(), 'run');
  const execute = vi.spyOn(runner, 'runSuite').mockResolvedValue([]);
  vi.spyOn(report, 'captureProvenance').mockImplementation(() => { throw new Error('no git'); });
  await expect(baseline(['--cases=R04', '--out=' + out])).rejects.toThrow('no git');
  expect(execute).not.toHaveBeenCalled();
  expect(existsSync(join(out, 'snapshot.json'))).toBe(false);
});

test('only mock comparisons depend on mock responses, all graders depend on tool evidence', () => {
  const read = (file: string) => file;
  const original = report.fingerprints('real', read);
  const change = (target: string) => (file: string) => file.endsWith(target) ? file + ' changed' : file;
  expect(report.fingerprints('real', change('mock.ts'))).toEqual(original);
  expect(report.fingerprints('mock', change('mock.ts')).mockHash).not.toEqual(report.fingerprints('mock', read).mockHash);
  expect(report.fingerprints('real', change('tool-evidence.ts')).graderHash).not.toBe(original.graderHash);
  expect(report.fingerprints('real', file => file === 'evidence.ts' ? 'redaction-only' : file).graderHash).toBe(original.graderHash);
});

test('mock snapshot comparison refuses to compare changed mock responses', async () => {
  const out = scratch();
  const results = await runner.runSuite(cases, {...config, out});
  const base = report.snapshot(cases, results, config, report.captureProvenance(config.mode));
  expect(compare(base, {...base, mockHash: 'other'}).exitCode).toBe(2);
});

test('failed aggregate storage reports recoverable summary JSON without clobbering existing files', async () => {
  const out = scratch();
  const rows = await runner.runSuite(cases, {...config, out});
  const snap = report.snapshot(cases, rows, config, report.captureProvenance(config.mode));
  writeFileSync(join(out, 'snapshot.json'), 'previous');
  const fallback = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(() => report.save(out, snap)).toThrow(/snapshot.json/);
  expect(JSON.parse(fallback.mock.calls[0][0])).toEqual(snap);
  expect(readFileSync(join(out, 'snapshot.json'), 'utf8')).toBe('previous');
});

test('the recorded source version survives a change during execution', async () => {
  const out = join(scratch(), 'run');
  const before = report.captureProvenance(config.mode);
  const capture = vi.spyOn(report, 'captureProvenance').mockReturnValue(before);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(runner, 'runSuite').mockImplementation(async () => {
    capture.mockImplementation(() => { throw new Error('git no longer available'); });
    return [];
  });
  const s = await baseline(['--cases=R04', '--out=' + out]);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(s).toMatchObject(before);
  expect(JSON.parse(readFileSync(join(out, 'snapshot.json'), 'utf8')).git).toEqual(before.git);
});

test('source drift is reported without substituting a later hash or losing the result', async () => {
  const out = join(scratch(), 'run');
  const before = report.captureProvenance(config.mode);
  vi.spyOn(report, 'captureProvenance').mockReturnValue(before);
  vi.spyOn(report, 'fingerprints').mockReturnValue({...before, graderHash: 'edited'});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const s = await baseline(['--cases=R04', '--trials=1', '--out=' + out]);
  expect(s.graderHash).toBe(before.graderHash);
  expect(s.global.passed).toBe(1);
  expect(s.sourceStatus).toBe('changed');
  expect(compare(s, s).exitCode).toBe(2);
  expect(readFileSync(join(out, 'report.md'), 'utf8')).toContain('源码');
});
