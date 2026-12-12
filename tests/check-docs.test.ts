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
      assert.ok(problems.some(p => p.includes(REQUIRED_RUNTIME_FILES[0])));
      assert.ok(problems.some(p => p.includes('src/core/does-not-exist.ts')));
    } finally {
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  });
});
