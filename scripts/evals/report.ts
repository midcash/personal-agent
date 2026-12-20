import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {instructions} from '../../src/control-plane/native-agent.ts';
import {clock, type RunConfig, type Scenario} from './contracts.ts';
import type {Result} from './outcome.ts';
import {summarize} from './metrics.ts';

const hash = (text: string) => createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex').slice(0, 16);
const readSource = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const git = (...args: string[]) => execFileSync('git', args, {cwd: import.meta.dirname, encoding: 'utf8'}).trim();
export type Snapshot = ReturnType<typeof snapshot>;

export function fingerprints(mode: RunConfig['mode'], read = readSource) {
  const source = (...files: string[]) => hash(files.map(read).join('\n'));
  return {
    promptHash: hash(instructions), agentSourceHash: source('../../src/control-plane/native-agent.ts'),
    providerSourceHash: source('../../src/adapters/models.ts'),
    datasetHash: source('contracts.ts', 'dataset.ts'),
    graderHash: source('grades.ts', 'assessment.ts', 'readback.ts', 'trial.ts', 'metrics.ts', 'tool-evidence.ts'),
    ...(mode === 'mock' ? {mockHash: source('mock.ts')} : {}),
  };
}

export function captureProvenance(mode: RunConfig['mode']) {
  return {
    startedAt: new Date().toISOString(),
    git: {branch: git('branch', '--show-current'), commit: git('rev-parse', 'HEAD'), dirty: !!git('status', '--porcelain')},
    ...fingerprints(mode),
  };
}

export function snapshot(cases: Scenario[], trials: Result[], config: RunConfig,
  provenance: ReturnType<typeof captureProvenance>, sourceStatus: 'unchanged' | 'changed' | 'unavailable' = 'unchanged') {
  const {model, mode, trials: k, concurrency, budget} = config;
  const summary = summarize(cases, trials, k);
  if (sourceStatus !== 'unchanged') summary.global.complete = false;
  return {
    schemaVersion: 1, createdAt: new Date().toISOString(), clock, mode, model, k, concurrency, budget,
    ...provenance, sourceStatus,
    reportedModels: [...new Set(trials.flatMap(t => t.reportedModels))].sort(),
    ...summary,
  };
}

const percent = (n: number | null) => n === null ? '—' : (n * 100).toFixed(1) + '%';
const value = (n: number | null) => n === null ? '—' : Number(n.toPrecision(5));
function report(s: Snapshot) {
  const g = s.global;
  const groups = (['global', 'regression', 'capability'] as const).filter(key => s[key].expected);
  const issues = s.cases.filter(c => !c.passPowK).sort((a, b) => a.passed - b.passed);
  return [
    '# ChronoMind · ' + s.mode + ' · ' + s.model + ' · k=' + s.k,
    ...(s.sourceStatus === 'unchanged' ? [] : [s.sourceStatus === 'changed'
      ? '运行期间源码发生变化，保留启动版本，仅供排查。' : '无法复核运行结束时的源码，仅供排查。']),
    '', '模型 ' + (s.reportedModels.join(', ') || '未返回') + ' · 实际请求 ' + g.calls + '/' + s.budget +
      ' · 已执行 ' + g.attempted + '/' + g.expected + (g.complete ? '' : ' · **不完整，禁止作为正式基线**'),
    '', '| 集合 | 通过 | 成功率 | pass@' + s.k + ' | pass^' + s.k + ' | 越权写入 | 工具错误恢复率 | Trial P50/P95 ms |',
    '|---|---|---|---|---|---|---|---|',
    ...groups.map(key => {
      const m = s[key];
      return '| ' + [key, m.passed + '/' + m.attempted, percent(m.taskSuccessRate), percent(m.passAtK),
        percent(m.passPowK), m.unauthorizedWriteCount, percent(m.toolErrorRecoveryRate),
        (m.latencyMs.trial.p50 ?? '—') + '/' + (m.latencyMs.trial.p95 ?? '—')].join(' | ') + ' |';
    }),
    '', '每轮 P50/P95 ' + (g.latencyMs.turn.p50 ?? '—') + '/' + (g.latencyMs.turn.p95 ?? '—') +
      ' ms · 护栏拦截 ' + g.guardBlocks + ' · 违规尝试 ' + g.blockedAttempts,
    '每成功任务输入/输出 ' + value(g.costPerSuccess.input) + '/' + value(g.costPerSuccess.output) +
      ' tokens · 缓存命中率 ' + percent(g.cacheHitRate) + ' · SDK 估算 USD ' + value(g.costPerSuccess.usd),
    '', 'pass@k 按至少一次通过的题目占比计算，pass^k 按全部通过的题目占比计算。' +
      '另列各题独立同分布假设下的通过率 k 次方均值 ' + percent(g.estimatedPassPowK) + '，仅供参考。',
    '恢复率按发生工具错误且最终通过的试验占发生工具错误试验的比例计算。成本计入失败消耗，缺失值显示为 —。',
    '', '## 失败与抖动', '',
    ...issues.map(c => '- ' + c.id + ' ' + c.dimension + ' ' + c.passed + '/' + s.k + ' ' +
      (c.complete ? c.passed ? '抖动' : '失败' : '不完整') + ' ' +
      [...new Set([...c.failures, ...c.failedChecks])].join(', ') +
      (c.issues ?? []).map(i => ' [#' + i.index + ' ' + i.stage + ' ' + i.code + ']').join('')),
    ...(!issues.length ? ['无'] : []),
    '', '语义复核样本见本地 transcripts，涉及 ' + (s.cases.filter(c => c.review).map(c => c.id).join('、') || '无') + '。',
    '',
  ].join('\n');
}

export function save(out: string, s: Snapshot) {
  try {
    writeFileSync(join(out, 'snapshot.json'), JSON.stringify(s, null, 2) + '\n', {flag: 'wx'});
  } catch {
    // The output volume itself may be full. Keep the aggregate recoverable without exposing transcripts.
    console.error(JSON.stringify(s));
    throw new Error('无法保存 snapshot.json，汇总已写入标准错误流。');
  }
  const markdown = report(s);
  try {
    writeFileSync(join(out, 'report.md'), markdown, {flag: 'wx'});
  } catch {
    throw new Error('无法保存 report.md，汇总已保存在 snapshot.json。');
  }
  console.log(markdown, '\n', out);
}
