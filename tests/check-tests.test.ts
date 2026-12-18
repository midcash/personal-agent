import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, expect, onTestFinished, test} from 'vitest';
import {
  findInventoryProblems,
  findPropertyCoverageProblems,
  PROPERTY_MANIFEST,
  testOutcomes,
} from '../scripts/check-tests.ts';

const RULES = `export type Window = {start: number; end: number};
export const LIMIT = 60;
export function clamp(n: number) { return Math.min(Math.max(n, 0), LIMIT); }
export function width(w: Window) { return w.end - w.start; }
`;
// A helper reached from fc.assert counts, and so does a namespace import.
const PROPERTIES = `import fc from 'fast-check';
import {test} from 'vitest';
import {clamp as bound} from '../src/core/rules.ts';
import * as rules from '../src/core/rules.ts';
const inRange = (n: number) => bound(n) >= 0;
test('rules hold', () => {
  fc.assert(fc.property(fc.integer(), inRange));
  fc.assert(fc.property(fc.integer(), fc.integer(), (a, b) => rules.width({start: a, end: b}) === b - a));
});
`;
const MANIFEST = {modules: {'src/core/rules.ts': {property: ['clamp', 'width'], exempt: {LIMIT: '常量。'}}}};

function project(overrides: Record<string, string | object | null> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-gates-'));
  onTestFinished(() => fs.rmSync(root, {recursive: true, force: true}));
  const files: Record<string, string | object | null> = {
    'src/core/rules.ts': RULES,
    'src/core/types.ts': 'export type Minutes = number;\n',
    'tests/rules.property.test.ts': PROPERTIES,
    [PROPERTY_MANIFEST]: MANIFEST,
    ...overrides,
  };
  for (const [file, content] of Object.entries(files)) {
    if (content === null) continue;
    fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
    fs.writeFileSync(path.join(root, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

const problems = (overrides?: Record<string, string | object | null>) =>
  findPropertyCoverageProblems(project(overrides)).problems;

describe('property coverage gate', () => {
  test('passes when every runtime export is classified and each property export is reached by fast-check', () => {
    expect(findPropertyCoverageProblems(project())).toEqual({problems: [], property: 2, exempt: 1, deferred: 0});
  });

  test('blocks a new export until it is classified', () => {
    expect(problems({'src/core/rules.ts': RULES + 'export const round = (n: number) => Math.round(n);\n'}))
      .toEqual(['src/core/rules.ts#round: export is not classified as property, exempt or deferred']);
  });

  test('blocks a new core module with runtime exports but accepts a type-only module', () => {
    expect(problems({'src/core/extra.ts': 'export function twice(n: number) { return n * 2; }\n'}))
      .toEqual([`src/core/extra.ts: runtime exports twice are not listed in ${PROPERTY_MANIFEST}`]);
    expect(problems({'src/core/extra.mts': 'export const half = (n: number) => n / 2;\n'}))
      .toEqual([`src/core/extra.mts: runtime exports half are not listed in ${PROPERTY_MANIFEST}`]);
  });

  test('blocks a property export that only an example test uses', () => {
    const example = `import fc from 'fast-check';
import {expect, test} from 'vitest';
import {clamp, width} from '../src/core/rules.ts';
test('examples', () => {
  expect(clamp(70)).toBe(60);
  fc.assert(fc.property(fc.integer(), n => width({start: 0, end: n}) === n));
});
`;
    expect(problems({'tests/rules.property.test.ts': example}))
      .toEqual(['src/core/rules.ts#clamp: listed as property but no fast-check run in tests/ reaches it']);
  });

  test('blocks a callback parameter that only shadows a property export', () => {
    const shadowed = PROPERTIES.replace('fc.integer(), inRange', 'fc.integer(), bound => bound >= 0');
    expect(problems({'tests/rules.property.test.ts': shadowed}))
      .toEqual(['src/core/rules.ts#clamp: listed as property but no fast-check run in tests/ reaches it']);
  });

  test('counts a named fast-check runner and a shorthand reference', () => {
    const named = `import {assert, integer, property} from 'fast-check';
import {test} from 'vitest';
import {clamp, width} from '../src/core/rules.ts';
const apply = (rules: {clamp: (n: number) => number}, n: number) => rules.clamp(n);
test('rules hold', () => {
  assert(property(integer(), n => apply({clamp}, n) >= 0 && width({start: 0, end: n}) === n));
});
`;
    expect(problems({'tests/rules.property.test.ts': named})).toEqual([]);
  });

  test('blocks deleting the property test', () => {
    expect(problems({'tests/rules.property.test.ts': null})).toEqual([
      'src/core/rules.ts#clamp: listed as property but no fast-check run in tests/ reaches it',
      'src/core/rules.ts#width: listed as property but no fast-check run in tests/ reaches it',
    ]);
  });

  test('blocks stale, duplicated and unexplained entries and a missing module', () => {
    const manifest = {modules: {
      'src/core/rules.ts': {property: ['clamp', 'width', 'gone'], exempt: {LIMIT: ' '}, deferred: {width: '稍后。'}},
      'src/core/removed.ts': {exempt: {old: '旧规则。'}},
    }};
    expect(problems({[PROPERTY_MANIFEST]: manifest}))
      .toEqual(['src/core/rules.ts: "exempt" must map each export name to a non-empty reason']);
    manifest.modules['src/core/rules.ts'].exempt.LIMIT = '常量。';
    expect(problems({[PROPERTY_MANIFEST]: manifest})).toEqual([
      'src/core/rules.ts#gone: listed as property but no longer exported',
      'src/core/rules.ts#width: listed as both property and deferred',
      'src/core/rules.ts#gone: listed as property but no fast-check run in tests/ reaches it',
      'src/core/removed.ts: listed in tests/property-coverage.json but the file does not exist',
    ]);
  });

  test('blocks a missing or malformed manifest', () => {
    expect(problems({[PROPERTY_MANIFEST]: null})).toEqual([`${PROPERTY_MANIFEST} missing`]);
    expect(problems({[PROPERTY_MANIFEST]: '{"modules": []}'})).toEqual([`${PROPERTY_MANIFEST} must contain a "modules" object`]);
  });
});

describe('test inventory gate', () => {
  const report = (root: string, tests: {title: string; suites?: string[]; status?: string}[]) => ({
    testResults: [{
      name: path.join(root, 'tests', 'rules.test.ts'),
      assertionResults: tests.map(t => ({ancestorTitles: t.suites ?? [], title: t.title, status: t.status ?? 'passed'})),
    }],
  });
  const root = path.resolve('fixture-root');
  const inventory = ['tests/rules.test.ts > clamp > keeps bounds', 'tests/rules.test.ts > width'];
  const run = (tests: {title: string; suites?: string[]; status?: string}[]) =>
    findInventoryProblems(inventory, testOutcomes(report(root, tests), root));
  const both = [{title: 'keeps bounds', suites: ['clamp']}, {title: 'width'}];

  test('passes when the collected tests match the inventory and all pass', () => {
    expect(run(both)).toEqual([]);
  });

  test('blocks a deleted or renamed test', () => {
    expect(run([both[0]])).toEqual(['test missing from the Vitest run: tests/rules.test.ts > width']);
    expect(run([both[0], {title: 'width stays positive'}])).toEqual([
      'test not in tests/test-inventory.json: tests/rules.test.ts > width stays positive',
      'test missing from the Vitest run: tests/rules.test.ts > width',
    ]);
  });

  test('blocks a skipped or todo test even when it is listed', () => {
    expect(run([both[0], {title: 'width', status: 'skipped'}]))
      .toEqual(['test did not pass (skipped): tests/rules.test.ts > width']);
    expect(run([...both, {title: 'later', status: 'todo'}]))
      .toEqual(['test did not pass (todo): tests/rules.test.ts > later']);
  });

  test('blocks duplicate test names, which would hide a deleted copy', () => {
    expect(run([...both, {title: 'width'}])).toEqual(['duplicate test name (2x), rename one: tests/rules.test.ts > width']);
    expect(findInventoryProblems([...inventory, inventory[1]], testOutcomes(report(root, both), root)))
      .toEqual(['tests/test-inventory.json contains duplicate entries']);
  });
});
