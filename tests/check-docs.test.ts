import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'vitest';
import {REQUIRED_RUNTIME_FILES, findProblems} from '../scripts/check.ts';

describe('repository docs-check', () => {
  test('current repository passes findProblems with zero drift', () => {
    assert.deepEqual(findProblems(), []);
  });

  test('reports missing required runtime files and broken README links', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-check-'));
    try {
      fs.writeFileSync(path.join(tmp, 'README.md'), 'Broken link [missing](src/core/does-not-exist.ts)\n', 'utf8');
      const problems = findProblems(tmp);
      for (const file of REQUIRED_RUNTIME_FILES) {
        assert.ok(problems.includes('required runtime file missing: ' + file), file);
      }
      assert.ok(problems.some(p => p.includes('src/core/does-not-exist.ts')));
    } finally {
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  });

  test('strips anchors and queries, ignores fences and external paths, and checks real references', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-links-'));
    try {
      for (const file of REQUIRED_RUNTIME_FILES) {
        fs.mkdirSync(path.dirname(path.join(tmp, file)), {recursive: true});
        fs.writeFileSync(path.join(tmp, file), '');
      }
      fs.writeFileSync(path.join(tmp, 'README.md'), [
        '[host](src/runtime/host.ts#setup) `src/core/ports.ts?raw=1`',
        '[remote](https://example.org/docs/unknown.md) `C:\\src\\missing.ts` `src/local\\example.ts`',
        '```md', '[ignored](src/fenced.ts) `tests/fenced.ts`', '```',
        '[missing](docs/missing.md?rev=1#section) `tests/unknown.ts#example`',
      ].join('\n'));
      assert.deepEqual(findProblems(tmp), [
        'README references missing path: docs/missing.md',
        'README references missing path: tests/unknown.ts',
      ]);
    } finally {
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  });
});
