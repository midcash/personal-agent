import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {checkDocs} from './check-docs.ts';

export {checkDocs, findProblems, REFERENCE_PREFIXES, REQUIRED_RUNTIME_FILES} from './check-docs.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

function main(): number {
  if (checkDocs()) return 1;

  const steps = [
    ['typescript/bin/tsc', '-p', 'tsconfig.json'],
    ['eslint/bin/eslint.js', '.'],
    ['dependency-cruiser/bin/dependency-cruiser.mjs', '--config', '.dependency-cruiser.mjs', 'src'],
    ['vitest/vitest.mjs', 'run'],
  ];
  for (const [bin, ...args] of steps) {
    const program = path.join(ROOT, 'node_modules', bin);
    console.log('Running:', program, ...args);
    const result = spawnSync(process.execPath, [program, ...args], {cwd: ROOT, stdio: 'inherit'});
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

if (import.meta.main) process.exitCode = main();
