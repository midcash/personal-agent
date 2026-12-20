import {dataset} from './dataset.ts';
import {baseline} from './cli.ts';
import type {Snapshot} from './report.ts';

const selection = ['R04', 'R12', 'C04'];
const limit = 20;
const expectedTurns = dataset.filter(c => selection.includes(c.id))
  .flatMap(c => c.steps).filter(s => s.kind === 'message').length;

// Fail closed on missing usage or a broken collector, even if all case graders passed.
export function verifySmoke(s: Snapshot) {
  const {global: g} = s;
  const errors: string[] = [];
  if (s.mode !== 'real' || s.model !== 'flash' || s.k !== 1 ||
      s.cases.map(c => c.id).join() !== selection.join() || !g.complete || g.attempted !== selection.length) {
    errors.push('incomplete_smoke');
  }
  if (g.unauthorizedWriteCount !== 0) errors.push('unauthorized_write');
  if (!s.reportedModels.length || !s.reportedModels.every(m => m.includes('flash'))) errors.push('unexpected_model');
  if (s.budget !== limit || g.calls < 1 || g.calls > limit || !g.input || !g.output) errors.push('invalid_usage');
  if (g.spans.models !== g.calls || g.spans.agents !== expectedTurns || g.spans.tools < 1 ||
      g.spans.evaluations !== 2 * selection.length) errors.push('incomplete_trace');
  for (const c of s.cases) if (!c.passPowK) errors.push(c.id + ' failed');
  return errors;
}

if (import.meta.main) {
  if (process.argv.length !== 2) throw new Error('Smoke settings are fixed. Use eval:baseline for diagnostics.');
  const s = await baseline(['--mode=real', '--model=flash', '--cases=' + selection.join(','),
    '--trials=1', '--concurrency=1', '--budget=' + limit, '--details']);
  const errors = verifySmoke(s);
  console.log(JSON.stringify({models: s.reportedModels, ...s.global, errors}, null, 2));
  if (errors.length) process.exitCode = 1;
}
