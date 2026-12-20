import type {Scenario, Trial} from './contracts.ts';
import {runTrial} from './trial.ts';

export interface RunConfig {
  model: 'flash' | 'pro';
  mode: 'real' | 'mock';
  trials: number;
  concurrency: number;
  budget: number;
  exportTraces: boolean;
  details: boolean;
  out: string;
}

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
  const results: Trial[] = [];
  let next = 0;
  async function worker() {
    while (!budget.closed && next < jobs.length) {
      const n = next++;
      const {scenario, index} = jobs[n];
      const trial = await execute(scenario, index, config, budget);
      results[n] = trial;
      if (trial.unauthorizedWrites) budget.stop();
    }
  }
  await Promise.all(Array.from({length: Math.min(jobs.length, config.concurrency)}, worker));
  return results;
}
