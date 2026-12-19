import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, expect, onTestFinished, test} from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');
const DEPCRUISE = path.join(ROOT, 'node_modules', 'dependency-cruiser', 'bin', 'dependency-cruiser.mjs');

// A miniature of the layered architecture checked by the real rules. Nothing is installed.
const PROJECT: Record<string, string> = {
  '.dependency-cruiser.mjs': fs.readFileSync(path.join(ROOT, '.dependency-cruiser.mjs'), 'utf8'),
  'tsconfig.json': JSON.stringify({compilerOptions: {module: 'nodenext', allowImportingTsExtensions: true, noEmit: true}}),
  'src/core/console-contracts.ts': "export type Reply = {text: string};\n",
  'src/core/rules.ts': "export const ok = () => true;\n",
  'src/adapters/store.ts': "import {ok} from '../core/rules.ts';\nexport const read = () => ok();\n",
  'src/adapters/local-calendar.ts': "export const open = () => ({});\n",
  'src/control-plane/session.ts':
    "import {read} from '../adapters/store.ts';\nimport type {Reply} from '../core/console-contracts.ts';\n" +
    'export const reply = (): Reply => ({text: String(read())});\n',
  'src/runtime/console-server.ts': "import {reply} from '../control-plane/session.ts';\nconsole.log(reply());\n",
  'src/web/main.tsx': "import type {Reply} from '../core/console-contracts.ts';\nexport const view = (r: Reply) => r.text;\n",
};

function cruise(changes: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-deps-'));
  onTestFinished(() => fs.rmSync(dir, {recursive: true, force: true}));
  for (const [file, content] of Object.entries({...PROJECT, ...changes})) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true});
    fs.writeFileSync(path.join(dir, file), content);
  }
  // The same arguments as scripts/check.ts. Its default reporter sets the exit code.
  const result = spawnSync(process.execPath, [DEPCRUISE, '--config', '.dependency-cruiser.mjs', 'src'], {cwd: dir, encoding: 'utf8'});
  if (result.error) throw result.error;
  const violations = [...result.stdout.matchAll(/^\s*error (\S+): (\S+) → (\S+)$/gm)]
    .map(([, rule, from, to]) => [rule, from, to]);
  return {status: result.status, violations};
}

describe('architecture dependency rules (dependency-cruiser)', {timeout: 60_000}, () => {
  test('pass when layers flow strictly downward and web imports only console contracts', () => {
    expect(cruise()).toEqual({status: 0, violations: []});
  });

  test('block upward layer imports, server-to-web imports, and unauthorized web imports', () => {
    const {status, violations} = cruise({
      'src/core/rules.ts': "import {read} from '../adapters/store.ts';\nexport const ok = () => read();\n",
      'src/adapters/store.ts': "import {reply} from '../control-plane/session.ts';\nexport const read = () => reply();\n",
      'src/control-plane/session.ts':
        "import '../runtime/console-server.ts';\nimport {open} from '../adapters/local-calendar.ts';\nimport {view} from '../web/main.tsx';\n" +
        "export const reply = () => ({text: String(Boolean(open) && view({text: 'x'}))});\n",
      'src/web/main.tsx':
        "import fs from 'node:fs';\nimport {ok} from '../core/rules.ts';\nexport const view = () => String(Boolean(fs) && ok());\n",
    });
    expect(status).not.toBe(0);
    expect(violations).toEqual(expect.arrayContaining([
      ['layer-l0-core-no-upward-import', 'src/core/rules.ts', 'src/adapters/store.ts'],
      ['layer-l1-adapters-no-upward-import', 'src/adapters/store.ts', 'src/control-plane/session.ts'],
      ['layer-l2-control-plane-no-upward-import', 'src/control-plane/session.ts', 'src/runtime/console-server.ts'],
      ['control-plane-no-calendar-adapter', 'src/control-plane/session.ts', 'src/adapters/local-calendar.ts'],
      ['server-no-web-import', 'src/control-plane/session.ts', 'src/web/main.tsx'],
      ['web-only-imports-contracts', 'src/web/main.tsx', 'src/core/rules.ts'],
      ['web-no-node-builtins', 'src/web/main.tsx', 'fs'],
    ]));
  });
});
