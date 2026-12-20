import type {RunConfig, Scenario} from './contracts.ts';
import {newTrial, noteIssue, type Result} from './outcome.ts';
import {runTrial} from './trial.ts';

// Reserve synchronously before each real provider stream, including concurrent turns.
// No async gap between checking and charging. Exhaustion cannot admit another request.
export function requestBudget(limit: number) {
  let calls = 0;
  let stopped = false;
  return {
    get calls() { return calls; },
    get closed() { return stopped || calls >= limit; },
    stop() { stopped = true; },
    take() {
      if (stopped || calls >= limit) return false;
      calls++;
      return true;
    },
  };
}

export async function runSuite(cases: Scenario[], config: RunConfig, execute = runTrial) {
  const budget = requestBudget(config.budget);
  const jobs = Array.from({length: config.trials}, (_, i) =>
    cases.map(scenario => ({scenario, index: i + 1}))).flat();
  const results: Result[] = [];
  let next = 0;
  async function worker() {
    while (!budget.closed && next < jobs.length) {
      const n = next++;
      const {scenario, index} = jobs[n];
      const started = performance.now();
      let reserved = 0;
      try {
        results[n] = await execute(scenario, index, config, {
          stop: () => budget.stop(),
          take() {
            if (!budget.take()) return false;
            reserved++;
            return true;
          },
        });
      } catch (error) {
        const failed = newTrial(scenario.id, index);
        failed.failure = 'infrastructure_error';
        failed.elapsedMs = Math.round(performance.now() - started);
        noteIssue(failed, 'execute', error, budget);
        results[n] = failed;
      }
      results[n].calls = Math.max(results[n].calls, reserved);
      if (results[n].unauthorizedWrites) budget.stop();
    }
  }
  await Promise.all(Array.from({length: Math.min(jobs.length, config.concurrency)}, worker));
  return results;
}
