import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {checkDocs} from './check-docs.ts';
import {checkPropertyCoverage, checkTestInventory, runVitest} from './check-tests.ts';

export {checkDocs, findProblems, REFERENCE_PREFIXES, REQUIRED_RUNTIME_FILES} from './check-docs.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

function main(): number {
  if (checkDocs()) return 1;

  const steps = [
    ['typescript/bin/tsc', '-p', 'tsconfig.json'],
    ['eslint/bin/eslint.js', '.', '--max-warnings', '0'],
    ['dependency-cruiser/bin/dependency-cruiser.mjs', '--config', '.dependency-cruiser.mjs', 'src'],
  ];
  for (const [bin, ...args] of steps) {
    const program = path.join(ROOT, 'node_modules', bin);
    console.log('Running:', program, ...args);
    const result = spawnSync(process.execPath, [program, ...args], {cwd: ROOT, stdio: 'inherit'});
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
  }
  if (checkPropertyCoverage()) return 1;
  const {status, outcomes} = runVitest();
  if (status !== 0) return status;
  return checkTestInventory(outcomes) ? 1 : 0;
}

if (import.meta.main) process.exitCode = main();
