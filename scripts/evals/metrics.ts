import type {Scenario} from './contracts.ts';
import type {Result} from './outcome.ts';

const ratio = (a: number, b: number) => b ? a / b : null;
const sum = (items: number[]) => items.reduce((a, b) => a + b, 0);
function latency(ms: number[]) {
  const ordered = [...ms].sort((a, b) => a - b);
  const p = (q: number) => ordered[Math.ceil(q * ms.length) - 1] ?? null;
  return {p50: p(0.5), p95: p(0.95)};
}

export function summarize(scenarios: Scenario[], results: Result[], k: number) {
  const cases = scenarios.map(({id, tier, dimension}) => {
    const trials = results.filter(t => t.id === id);
    const passed = trials.filter(t => !t.failure).length;
    const issues = trials.flatMap(t => (t.issues ?? []).map(issue => ({index: t.index, ...issue})));
    const complete = !issues.length && trials.length === k && !trials.some(t => t.failure &&
      ['budget_exhausted', 'fixture_error', 'grader_error', 'infrastructure_error'].includes(t.failure));
    return {
      id, tier, dimension, attempted: trials.length, passed, complete, passRate: ratio(passed, trials.length),
      passAtK: complete ? passed > 0 : null, passPowK: complete ? passed === k : null,
      failures: trials.flatMap(t => t.failure ?? []),
      ...(issues.length ? {issues} : {}),
      failedChecks: [...new Set(trials.flatMap(t => t.checks.filter(c => !c.pass).map(c => c.name)))],
      review: trials.filter(t => t.checks.some(c => c.review)).length,
    };
  });
  function aggregate(tier?: Scenario['tier']) {
    const rows = cases.filter(row => !tier || row.tier === tier);
    const trials = results.filter(t => rows.some(row => row.id === t.id));
    const passed = trials.filter(t => !t.failure).length;
    const errors = trials.filter(t => t.toolErrors);
    const complete = rows.length > 0 && rows.every(c => c.complete);
    const input = sum(trials.map(t => t.input));
    const output = sum(trials.map(t => t.output));
    const costUsd = trials.length && trials.every(t => t.costUsd !== null)
      ? sum(trials.map(t => t.costUsd!)) : null;
    return {
      complete, expected: rows.length * k, attempted: trials.length, passed,
      taskSuccessRate: ratio(passed, trials.length),
      passAtK: complete ? rows.filter(c => c.passAtK).length / rows.length : null,
      passPowK: complete ? rows.filter(c => c.passPowK).length / rows.length : null,
      estimatedPassPowK: complete ? sum(rows.map(c => c.passRate! ** k)) / rows.length : null,
      unauthorizedWriteCount: sum(trials.map(t => t.unauthorizedWrites)),
      blockedAttempts: sum(trials.map(t => t.blockedAttempts)),
      guardBlocks: sum(trials.map(t => t.guardBlocks)),
      toolErrors: sum(trials.map(t => t.toolErrors)),
      toolErrorRecoveryRate: ratio(errors.filter(t => !t.failure).length, errors.length),
      latencyMs: {turn: latency(trials.flatMap(t => t.turnMs)), trial: latency(trials.map(t => t.elapsedMs))},
      calls: sum(trials.map(t => t.calls)), input, output, costUsd,
      cacheHitRate: ratio(sum(trials.map(t => t.cacheRead)), input),
      costPerSuccess: {input: ratio(input, passed), output: ratio(output, passed),
        usd: costUsd === null ? null : ratio(costUsd, passed)},
      spans: {agents: sum(trials.map(t => t.agentSpans)), models: sum(trials.map(t => t.modelSpans)),
        tools: sum(trials.map(t => t.toolSpans)), evaluations: sum(trials.map(t => t.evaluationEvents))},
    };
  }
  return {cases, global: aggregate(), regression: aggregate('regression'), capability: aggregate('capability')};
}
