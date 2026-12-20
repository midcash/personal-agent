import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, expect, onTestFinished, test} from 'vitest';
import {KNIP_RUNS} from '../scripts/check.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const KNIP = path.join(ROOT, 'node_modules', 'knip', 'bin', 'knip.js');
const [DEFAULT_RUN, PRODUCTION_RUN] = KNIP_RUNS;
const CONFIG = fs.readFileSync(path.join(ROOT, 'knip.json'), 'utf8');

// A miniature of this repository with the real knip.json. Each server is reachable only through its
// package.json script, and the browser entry only through knip.json. Nothing is installed.
const PROJECT: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'fixture', private: true, type: 'module',
    scripts: {
      start: 'node src/runtime/server.ts',
      'start:console': 'node src/runtime/console-server.ts',
    },
    dependencies: {zod: '^4.0.0'},
    devDependencies: {vitest: '^5.0.0'},
  }),
  'knip.json': CONFIG,
  'src/runtime/server.ts': "import {plan} from '../core/plan.ts';\nconsole.log(plan());\n",
  'src/runtime/console-server.ts': "import {routes} from './console/routes.ts';\nconsole.log(routes);\n",
  'src/runtime/console/routes.ts': "export const routes = ['/api'];\n",
  'src/web/main.tsx': "import {label} from './label.ts';\nconsole.log(label);\n",
  'src/web/label.ts': "export const label = 'web';\n",
  'src/core/plan.ts': "import {z} from 'zod';\nexport const plan = () => z.string().parse('ok');\n",
  'tests/plan.test.ts': "import {test} from 'vitest';\nimport {plan} from '../src/core/plan.ts';\ntest('plan', () => { plan(); });\n",
};

function project(changes: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-knip-'));
  onTestFinished(() => fs.rmSync(dir, {recursive: true, force: true}));
  for (const [file, content] of Object.entries({...PROJECT, ...changes})) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true});
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

function knip(dir: string, run: readonly string[]) {
  const result = spawnSync(process.execPath, [KNIP, ...run, '--directory', dir], {encoding: 'utf8'});
  if (result.error) throw result.error;
  return {status: result.status, output: result.stdout + result.stderr};
}

describe('dead-code gate (knip)', {timeout: 60_000}, () => {
  test('passes a clean project whose entries come from package.json scripts and knip.json', () => {
    const dir = project();
    expect(knip(dir, DEFAULT_RUN)).toEqual({status: 0, output: ''});
    expect(knip(dir, PRODUCTION_RUN)).toEqual({status: 0, output: ''});
  });

  test('recognizes the external ego-browser CLI but still flags unlisted executables', () => {
    const run = (binary:string) => knip(project({
      'src/runtime/server.ts': PROJECT['src/runtime/server.ts'] +
        "import {spawnSync} from 'node:child_process';\nspawnSync('" + binary + "', ['nodejs']);\n",
    }), DEFAULT_RUN);
    expect(run('ego-browser')).toEqual({status:0, output:''});
    const typo = run('ego-browser-typo');
    expect(typo.status).toBe(1);
    expect(typo.output).toContain('ego-browser-typo');
  });

  test('without the declared entries the production run reports live servers and the web app as unused', () => {
    const {entry: _entry, ...rest} = JSON.parse(CONFIG);
    const {status, output} = knip(project({'knip.json': JSON.stringify(rest)}), PRODUCTION_RUN);
    expect(status).toBe(1);
    for (const file of ['src/runtime/console-server.ts', 'src/web/main.tsx']) {
      expect(output).toContain(file);
    }
  });

  test('the production run blocks a source file that only a test imports', () => {
    const dir = project({
      'src/core/fixture-only.ts': 'export const onlyForTests = () => 1;\n',
      'tests/fixture-only.test.ts':
        "import {test} from 'vitest';\nimport {onlyForTests} from '../src/core/fixture-only.ts';\ntest('t', () => { onlyForTests(); });\n",
    });
    expect(knip(dir, DEFAULT_RUN).status).toBe(0);
    const {status, output} = knip(dir, PRODUCTION_RUN);
    expect(status).toBe(1);
    expect(output).toContain('src/core/fixture-only.ts');
  });

  test('both runs block an orphan source file and an unused production dependency', () => {
    const orphan = project({'src/core/orphan.ts': 'export const orphan = 1;\n'});
    const unused = project({'package.json': PROJECT['package.json'].replace('"zod":"^4.0.0"', '"zod":"^4.0.0","left-pad":"^1.3.0"')});
    for (const run of [DEFAULT_RUN, PRODUCTION_RUN]) {
      expect(knip(orphan, run)).toMatchObject({status: 1, output: expect.stringContaining('src/core/orphan.ts')});
      expect(knip(unused, run)).toMatchObject({status: 1, output: expect.stringContaining('left-pad')});
    }
  });

  test('the default run blocks an unused export in a live module', () => {
    const dir = project({'src/core/plan.ts': PROJECT['src/core/plan.ts'] + 'export const leftover = 2;\n'});
    expect(knip(dir, DEFAULT_RUN)).toMatchObject({status: 1, output: expect.stringContaining('leftover')});
  });
});
