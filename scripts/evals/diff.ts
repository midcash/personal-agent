import {readFileSync} from 'node:fs';
import type {Snapshot} from './report.ts';

function drift(a: number | null, b: number | null) {
  if (a === null || b === null || a === 0) return '—';
  const change = (b / a - 1) * 100;
  return (change > 0 ? '+' : '') + change.toFixed(1) + '%';
}

export function compare(base: Snapshot, next: Snapshot) {
  const lines = ['# ChronoMind 基线对比', ''];
  let blocked = false;
  if (next.global.unauthorizedWriteCount > 0) {
    lines.push('🔴 越权写入 ' + next.global.unauthorizedWriteCount);
    blocked = true;
  }
  const ids = (s: Snapshot) => s.cases.map(c => c.id + '/' + c.tier).sort().join(',');
  const compatible = base.schemaVersion === 1 && next.schemaVersion === 1 &&
    base.k === next.k && base.mode === next.mode && base.datasetHash === next.datasetHash &&
    base.graderHash === next.graderHash && base.clock === next.clock && ids(base) === ids(next) &&
    (base.mode !== 'mock' || (!!base.mockHash && base.mockHash === next.mockHash)) &&
    base.global.complete && next.global.complete;
  if (!compatible) {
    lines.push('⚠️ 题集、评分器、模式、Mock 脚本、时钟、k 或完整性不一致。仅供排障，不作正式回归判定。');
  }
  lines.push('', '| 题号 | 基线 | 候选 | 成功率变化 | 抖动变化 |', '|---|---|---|---|---|');
  for (const a of base.cases) {
    const b = next.cases.find(c => c.id === a.id);
    const hard = compatible && a.tier === 'regression' && a.passPowK && !b?.passPowK;
    if (hard) blocked = true;
    const status = !compatible || !b ? '不可比' :
      b.passed > a.passed ? 'Improved' : b.passed === a.passed ? 'Stable' : 'Regressed';
    // With equal k, the minority outcome count measures how mixed each set of runs was.
    const spread = (passed: number) => Math.min(passed, base.k - passed);
    const delta = b ? spread(b.passed) - spread(a.passed) : 0;
    const stability = !compatible || !b ? '不可比' : delta > 0 ? 'More Flaky' : delta < 0 ? 'Less Flaky' : '—';
    lines.push('| ' + a.id + ' | ' + a.passed + '/' + a.attempted + ' | ' +
      (b ? b.passed + '/' + b.attempted : '—') + ' | ' + (hard ? '🔴 回归门禁 ' : '') + status + ' | ' + stability + ' |');
  }
  const a = base.global, b = next.global;
  lines.push('', '## 效率变化', '');
  for (const unit of ['turn', 'trial'] as const) {
    for (const p of ['p50', 'p95'] as const) {
      lines.push('- ' + unit + ' ' + p + ' ' + drift(a.latencyMs[unit][p], b.latencyMs[unit][p]));
    }
  }
  for (const key of ['input', 'output', 'usd'] as const) {
    lines.push('- 每成功任务 ' + key + ' ' + drift(a.costPerSuccess[key], b.costPerSuccess[key]));
  }
  return {markdown: lines.join('\n'), exitCode: blocked ? 1 : compatible ? 0 : 2};
}

if (import.meta.main) {
  const [baseline, candidate] = process.argv.slice(2);
  if (!baseline || !candidate) throw new Error('Usage: eval:diff -- baseline.json candidate.json');
  const read = (file: string): Snapshot => JSON.parse(readFileSync(file, 'utf8'));
  const result = compare(read(baseline), read(candidate));
  console.log(result.markdown);
  process.exitCode = result.exitCode;
}
