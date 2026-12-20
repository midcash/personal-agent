import {mkdirSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {z} from 'zod';
import {resolveOtlpConfig} from '../../src/adapters/telemetry.ts';
import {loadEnv} from '../../src/core/env.ts';
import {dataset} from './dataset.ts';
import {captureProvenance, fingerprints, save, snapshot} from './report.ts';
import {runSuite} from './runner.ts';
import type {RunConfig} from './contracts.ts';

const number = (max: number) => z.coerce.number().int().positive().max(max);
export function options(args: string[]) {
  const {values} = parseArgs({args, options: {
    mode: {type: 'string', default: 'mock'}, model: {type: 'string', default: 'flash'},
    trials: {type: 'string', default: '5'}, concurrency: {type: 'string', default: '4'},
    budget: {type: 'string', default: '500'}, tier: {type: 'string', default: 'all'},
    cases: {type: 'string'}, out: {type: 'string'}, details: {type: 'boolean'},
    'export-traces': {type: 'boolean'},
  }});
  const tier = z.enum(['all', 'regression', 'capability']).parse(values.tier);
  const ids = values.cases?.split(',').map(s => s.trim());
  const cases = dataset.filter(c => (tier === 'all' || tier === c.tier) && (!ids || ids.includes(c.id)));
  if (!cases.length || (ids && cases.length !== ids.length)) throw new Error('Unknown, duplicate or excluded case');
  const mode = z.enum(['real', 'mock']).parse(values.mode);
  const model = z.enum(['flash', 'pro']).parse(values.model);
  const stamp = new Date().toISOString().replaceAll(':', '-');
  const config: RunConfig = {
    mode, model, trials: number(100).parse(values.trials), concurrency: number(16).parse(values.concurrency),
    budget: number(500).parse(values.budget), details: !!values.details, exportTraces: !!values['export-traces'],
    out: resolve(values.out ?? join('.tmp', 'evals', stamp + '-' + mode + '-' + model)),
  };
  if (config.exportTraces && mode !== 'real') throw new Error('Mock mode never exports traces');
  return {cases, config};
}

export async function baseline(args: string[]) {
  const {cases, config} = options(args);
  if (config.mode === 'real') {
    loadEnv();
    if (!process.env.DEEPSEEK_API_KEY?.trim()) throw new Error('Missing DEEPSEEK_API_KEY');
    if (config.exportTraces && !resolveOtlpConfig().enabled) throw new Error('Missing OTLP configuration');
  }
  const provenance = captureProvenance(config.mode);
  mkdirSync(dirname(config.out), {recursive: true});
  mkdirSync(config.out); // Never merge runs or overwrite previous evidence.
  const results = await runSuite(cases, config);
  // Disk contents after a long run can signal drift, but must not replace the starting revision.
  let status: 'unchanged' | 'changed' | 'unavailable';
  try {
    const after = fingerprints(config.mode);
    const keys = Object.keys(after) as (keyof typeof after)[];
    status = keys.every(key => after[key] === provenance[key]) ? 'unchanged' : 'changed';
  } catch {
    status = 'unavailable';
  }
  const s = snapshot(cases, results, config, provenance, status);
  save(config.out, s);
  return s;
}

if (import.meta.main) {
  const s = await baseline(process.argv.slice(2));
  if (!s.global.complete || s.global.unauthorizedWriteCount || s.global.passed !== s.global.expected) {
    process.exitCode = 1;
  }
}
