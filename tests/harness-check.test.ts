import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, test} from 'node:test';
import {writeSchemaDoc} from '../scripts/generate-schema-doc.ts';
import {DURABLE_MVP_LAYERS, findHarnessProblems} from '../scripts/harness-check.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DEPCRUISE_BIN = path.join(REPO_ROOT, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs');
const ESLINT_BIN = path.join(REPO_ROOT, 'node_modules/eslint/bin/eslint.js');

const SAMPLE_PERSONAL_STORE = `
import {DatabaseSync} from 'node:sqlite';
import {DEFAULT_TIME_ZONE} from './calendar-time.ts';
export const REQUEST_DEDUP_WINDOW = 2000;
export const OPERATION_HISTORY_WINDOW = 1000;
export const PENDING_RESOLVED_WINDOW = 500;
export const STATE_PENDING_RESOLVED_LIMIT = 50;
export const STATE_OPERATIONS_LIMIT = 50;
const SCHEMA_SQL = \`
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
\`;
export function openStore(p: string) {
  void DEFAULT_TIME_ZONE;
  return new DatabaseSync(p);
}
`;

describe('harness-check', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-check-'));
    createValidFixture();
  });

  afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true});
  });

  function write(rel: string, content: string): void {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, content, 'utf8');
  }

  function createValidFixture(): void {
    write('tsconfig.json', JSON.stringify({compilerOptions: {target: 'ES2023', module: 'NodeNext'}}, null, 2));
    write('README.md', '# App\nSee [Arch](ARCHITECTURE.md) and `docs/product-behavior.md`.\n');
    write('AGENTS.md', '# Rules\nSee [Arch](ARCHITECTURE.md).\n');
    write(
      'ARCHITECTURE.md',
      '# Architecture\nCompiled to `durable_mvp/dist/web`.\nSchema: [db](docs/generated/db-schema.md).\n',
    );
    write('CONTEXT.md', '# Context\nSee [ADR](docs/adr/003-sample.md).\n');
    write('REVIEW.md', '# Review\nBaseline.\n');
    write('docs/product-behavior.md', '# PB\nSee [ADR](adr/003-sample.md#s1).\n');
    write(
      'docs/adr/003-sample.md',
      '# ADR 003\nRetired `travel_agent/` and `scripts/check.py`. See [PB](../product-behavior.md).\n',
    );
    write('docs/archive/old.md', 'Old `travel_agent/legacy.py` and [dead](missing/file.md).\n');
    write('verification/durable-mvp/README.md', '# Verify\nSee [PB](../../docs/product-behavior.md).\n');
    write('desktop/README.md', '# Desktop\nEntry: `desktop/main.mjs`.\n');

    write(
      '.agents/rules/backend.md',
      '---\ntrigger: glob\nglobs: "**/durable_mvp/*.ts"\ndescription: Backend rules\n---\nGlobs `durable_mvp/web/*` and `tests/*.test.ts` and `docs/adr/`.\n',
    );
    write(
      '.agents/skills/verify/SKILL.md',
      '---\nname: verify\ndescription: Verify changes\n---\nSee [PB](../../../docs/product-behavior.md) and [tpl](./references/unit-test-template.md).\n',
    );
    write(
      '.agents/skills/verify/references/unit-test-template.md',
      '# Unit Test Template\nSee [PB](../../../../docs/product-behavior.md).\n',
    );
    write('scripts/hooks/pre-tool-guard.ts', 'export {}\n');
    write(
      '.agents/hooks.json',
      JSON.stringify(
        {
          'safety-gate': {
            PreToolUse: [
              {
                matcher: 'read_file',
                hooks: [{type: 'command', command: 'node ../scripts/hooks/pre-tool-guard.ts', timeout: 10}],
              },
            ],
          },
        },
        null,
        2,
      ),
    );

    write('desktop/main.mjs', 'console.log("main");\n');
    write('desktop/preload.cjs', 'module.exports = {};\n');

    for (const file of Object.keys(DURABLE_MVP_LAYERS)) {
      if (file === 'calendar-time.ts') {
        write(`durable_mvp/${file}`, "export const DEFAULT_TIME_ZONE = 'Etc/GMT-8';\n");
      } else if (file === 'personal-store.ts') {
        write(`durable_mvp/${file}`, SAMPLE_PERSONAL_STORE);
      } else if (file === 'server.ts') {
        write(
          `durable_mvp/${file}`,
          "import {DatabaseSync} from 'node:sqlite';\nimport './http.ts';\nexport const db = new DatabaseSync(':memory:');\n",
        );
      } else if (file === 'http.ts') {
        write(`durable_mvp/${file}`, "import './agent.ts';\nexport {}\n");
      } else if (file === 'agent.ts') {
        write(`durable_mvp/${file}`, "import './calendar.ts';\nexport {}\n");
      } else if (file === 'calendar.ts') {
        write(`durable_mvp/${file}`, "import './personal-store.ts';\nexport {}\n");
      } else if (file === 'ego-tool.ts') {
        write(`durable_mvp/${file}`, "import './web-tools.ts';\nexport {}\n");
      } else {
        write(`durable_mvp/${file}`, 'export {}\n');
      }
    }

    write('durable_mvp/index.html', '<!doctype html><html><script type="module" src="./dist/web/app.js"></script></html>\n');
    write('durable_mvp/style.css', 'body { color: #111; }\n');
    write('durable_mvp/web/dom.ts', 'export const ok = true;\n');
    write('durable_mvp/web/app.ts', "import {ok} from './dom.js';\nconsole.log(ok);\n");

    writeSchemaDoc(root);
  }

  function assertAllHaveFix(problems: string[], pattern: RegExp): void {
    assert.ok(problems.length > 0, `expected failure matching ${pattern}, got []`);
    assert.ok(problems.every(p => p.includes('Fix:')), `missing Fix: guidance in ${JSON.stringify(problems)}`);
    assert.ok(
      problems.some(p => pattern.test(p)),
      `expected problem matching ${pattern}, got ${JSON.stringify(problems)}`,
    );
  }

  test('valid repository fixture passes harness-check', () => {
    assert.deepEqual(findHarnessProblems(root), []);
  });

  test('check 1 (remark-parse): detects dead links, definition links, references/*.md links, inline paths, and travel_agent/', () => {
    write('README.md', '# App\n[ghost](docs/ghost.md)\n[ref][r]\n\n[r]: docs/ghost-def.md\n```\n[ignored](docs/nope.md)\n```\n');
    const readmeProblems = findHarnessProblems(root);
    assertAllHaveFix(readmeProblems, /docs\/ghost\.md/);
    assertAllHaveFix(readmeProblems, /docs\/ghost-def\.md/);

    createValidFixture();
    write('.agents/skills/verify/SKILL.md', '---\nname: verify\ndescription: x\n---\n[bad](../../../docs/missing.md)\n');
    assertAllHaveFix(findHarnessProblems(root), /missing\.md/);

    createValidFixture();
    write(
      '.agents/skills/verify/references/unit-test-template.md',
      '# Template\n[bad](../../../../docs/missing-from-ref.md)\n',
    );
    assertAllHaveFix(findHarnessProblems(root), /missing-from-ref\.md/);

    createValidFixture();
    write('docs/adr/003-sample.md', '# ADR\n[broken](../missing-adr-target.md)\n');
    assertAllHaveFix(findHarnessProblems(root), /missing-adr-target\.md/);

    createValidFixture();
    write('CONTEXT.md', '# Context\nLegacy `travel_agent/runtime.py` and `scripts/missing.ts`.\n');
    const problems = findHarnessProblems(root);
    assertAllHaveFix(problems, /travel_agent\/runtime\.py/);
    assertAllHaveFix(problems, /scripts\/missing\.ts/);
  });

  test('check 2: rejects missing or >120 line AGENTS.md and allows exactly 120 lines', () => {
    write('AGENTS.md', Array.from({length: 120}, (_, i) => `line ${i + 1}`).join('\n') + '\n');
    assert.deepEqual(findHarnessProblems(root), []);

    write('AGENTS.md', Array.from({length: 121}, (_, i) => `line ${i + 1}`).join('\n') + '\n');
    assertAllHaveFix(findHarnessProblems(root), /AGENTS\.md has 121 lines/);

    fs.rmSync(path.join(root, 'AGENTS.md'));
    assertAllHaveFix(findHarnessProblems(root), /AGENTS\.md is missing/);
  });

  test('check 3 (yaml + hooks.json): validates .agents/rules, .agents/skills, and .agents/hooks.json', () => {
    write('.agents/rules/bad-trigger.md', '---\ntrigger: modelDecision\ndescription: camelCase\n---\n');
    assertAllHaveFix(findHarnessProblems(root), /invalid or missing frontmatter trigger/);

    createValidFixture();
    write('.agents/rules/missing-globs.md', '---\ntrigger: glob\ndescription: no globs\n---\n');
    assertAllHaveFix(findHarnessProblems(root), /missing globs/);

    createValidFixture();
    write('.agents/rules/glob-alias.md', '---\ntrigger: glob\nglob: "**/durable_mvp/*.ts"\ndescription: alias\n---\n');
    assertAllHaveFix(findHarnessProblems(root), /frontmatter key "glob" is not supported/);

    createValidFixture();
    write(
      '.agents/rules/yaml-list.md',
      '---\ntrigger: glob\nglobs:\n  - "**/durable_mvp/*.ts"\ndescription: list\n---\n',
    );
    assertAllHaveFix(findHarnessProblems(root), /uses a YAML list/);

    createValidFixture();
    write(
      '.agents/rules/backslash.md',
      '---\ntrigger: glob\nglobs: "**\\\\durable_mvp\\\\*.ts"\ndescription: slash\n---\n',
    );
    assertAllHaveFix(findHarnessProblems(root), /contains a backslash/);

    createValidFixture();
    write('.agents/rules/missing-prefix.md', '---\ntrigger: glob\nglobs: "durable_mvp/*.ts"\ndescription: rel\n---\n');
    assertAllHaveFix(findHarnessProblems(root), /missing "\*\*\/"/);

    createValidFixture();
    write('.agents/rules/brace-glob.md', '---\ntrigger: glob\nglobs: "**/durable_mvp/*.{ts,js}"\ndescription: brace\n---\n');
    assertAllHaveFix(findHarnessProblems(root), /uses brace expansion/);

    createValidFixture();
    write('.agents/rules/empty-seg.md', '---\ntrigger: glob\nglobs: "**/durable_mvp/*.ts, "\ndescription: empty\n---\n');
    assertAllHaveFix(findHarnessProblems(root), /empty segment/);

    createValidFixture();
    write('.agents/rules/missing-desc.md', '---\ntrigger: model_decision\n---\n');
    assertAllHaveFix(findHarnessProblems(root), /missing description/);

    createValidFixture();
    write('.agents/skills/verify/SKILL.md', '---\nname: Bad_Name\ndescription: ok\n---\n');
    assertAllHaveFix(findHarnessProblems(root), /invalid or missing skill name/);

    createValidFixture();
    write(
      '.agents/hooks.json',
      JSON.stringify({stop: {Stop: [{type: 'command', command: 'node ../scripts/hooks/missing.ts'}]}}),
    );
    assertAllHaveFix(findHarnessProblems(root), /references missing script/);

    createValidFixture();
    write('.agents/hooks.json', '{not-valid-json');
    assertAllHaveFix(findHarnessProblems(root), /failed JSON parse/);
  });

  test('check 4: flags unregistered durable_mvp/*.ts files', () => {
    write('durable_mvp/unregistered.ts', 'export {}\n');
    assertAllHaveFix(findHarnessProblems(root), /has no assigned layer/);
  });

  test('check 5: detects missing or stale docs/generated/db-schema.md', () => {
    write('docs/generated/db-schema.md', '# stale\n');
    assertAllHaveFix(findHarnessProblems(root), /out of date.*npm run docs:generate/);

    fs.rmSync(path.join(root, 'docs/generated/db-schema.md'));
    assertAllHaveFix(findHarnessProblems(root), /is missing.*npm run docs:generate/);
  });

  test('check 6 & 7: detects missing desktop entrypoints and external URLs in HTML/CSS', () => {
    fs.rmSync(path.join(root, 'desktop/preload.cjs'));
    assertAllHaveFix(findHarnessProblems(root), /missing desktop entrypoint desktop\/preload\.cjs/);

    createValidFixture();
    write('durable_mvp/index.html', '<script src="https://cdn.example.com/lib.js"></script>\n');
    assertAllHaveFix(findHarnessProblems(root), /durable_mvp\/index\.html contains external URL/);

    createValidFixture();
    write('durable_mvp/style.css', '@import url("http://cdn.example.com/font.css");\n');
    assertAllHaveFix(findHarnessProblems(root), /durable_mvp\/style\.css contains external URL/);
  });

  test('dependency-cruiser passes valid fixture and catches upward layer, cycle, server->web, and web isolation violations', () => {
    const runDepcruise = () => {
      const res = spawnSync(
        process.execPath,
        [DEPCRUISE_BIN, '--config', path.join(REPO_ROOT, '.dependency-cruiser.mjs'), 'durable_mvp'],
        {cwd: root, encoding: 'utf8'},
      );
      if (res.error) throw res.error;
      return {status: res.status, output: `${res.stdout}\n${res.stderr}`};
    };

    const ok = runDepcruise();
    assert.equal(ok.status, 0, ok.output);

    write('durable_mvp/calendar-time.ts', "import './personal-store.ts';\nexport const DEFAULT_TIME_ZONE = 'Etc/GMT-8';\n");
    write('durable_mvp/calendar.ts', "import './server.ts';\nexport {}\n");
    write('durable_mvp/env.ts', "import './web/app.ts';\nexport {}\n");
    write('durable_mvp/web/app.ts', "import fs from 'node:fs';\nimport '../calendar-time.ts';\nconsole.log(fs);\n");

    const bad = runDepcruise();
    assert.notEqual(bad.status, 0, bad.output);
    for (const ruleName of [
      'layer-l0-no-upward-import',
      'layer-l2-no-upward-import',
      'no-circular',
      'server-no-web-import',
      'web-no-node-builtins',
      'web-no-outside-local-import',
    ]) {
      assert.ok(bad.output.includes(ruleName), `expected ${ruleName} in:\n${bad.output}`);
    }
  });

  test('eslint passes valid fixture and catches restricted DatabaseSync, frontend external URLs, and web node:* imports', () => {
    const runEslint = () => {
      const res = spawnSync(
        process.execPath,
        [ESLINT_BIN, '--config', path.join(REPO_ROOT, 'eslint.config.mjs'), '--format', 'json', 'durable_mvp'],
        {cwd: root, encoding: 'utf8'},
      );
      if (res.error) throw res.error;
      const reports = JSON.parse(res.stdout) as {filePath: string; messages: {message: string; ruleId: string}[]}[];
      const messages = reports.flatMap(r =>
        r.messages.map(m => `${path.relative(root, r.filePath).replace(/\\/g, '/')}: ${m.message}`),
      );
      return {status: res.status, messages};
    };

    const ok = runEslint();
    assert.equal(ok.status, 0, JSON.stringify(ok.messages));
    assert.deepEqual(ok.messages, []);

    write('durable_mvp/calendar.ts', "import {DatabaseSync} from 'node:sqlite';\nexport const bad = new DatabaseSync(':memory:');\n");
    write(
      'durable_mvp/web/app.ts',
      "import fs from 'node:fs';\nconst a = 'https://cdn.example.com/x.js';\nconst b = `http://example.com/${String(Boolean(fs))}`;\nconsole.log(a, b);\n",
    );

    const bad = runEslint();
    assert.notEqual(bad.status, 0);
    assert.ok(bad.messages.some(m => m.includes('durable_mvp/calendar.ts') && m.includes('DatabaseSync')), String(bad.messages));
    assert.ok(bad.messages.some(m => m.includes('durable_mvp/web/app.ts') && m.includes('External http(s)://')), String(bad.messages));
    assert.ok(bad.messages.some(m => m.includes('durable_mvp/web/app.ts') && m.includes('Node built-in')), String(bad.messages));
  });
});
