import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, onTestFinished, test, vi} from 'vitest';
import {
  checkTestInventory,
  findInventoryProblems,
  findPropertyCoverageProblems,
  inventoryShards,
  PROPERTY_MANIFEST,
  readInventory,
  testOutcomes,
  updateInventory,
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
      'test not in tests/test-inventory: tests/rules.test.ts > width stays positive',
      'test missing from the Vitest run: tests/rules.test.ts > width',
    ]);
  });

  test('blocks a skipped or todo test even when it is listed', () => {
    expect(run([both[0], {title: 'width', status: 'skipped'}]))
      .toEqual(['test did not pass (skipped): tests/rules.test.ts > width']);
    expect(run([...both, {title: 'later', status: 'todo'}]))
      .toEqual(['test did not pass (todo): tests/rules.test.ts > later']);
    expect(run([both[0], {title: 'width', status: 'failed'}]))
      .toEqual(['test did not pass (failed): tests/rules.test.ts > width']);
  });

  test('blocks duplicate test names, which would hide a deleted copy', () => {
    expect(run([...both, {title: 'width'}])).toEqual(['duplicate test name (2x), rename one: tests/rules.test.ts > width']);
    expect(findInventoryProblems([...inventory, inventory[1]], testOutcomes(report(root, both), root)))
      .toEqual(['tests/test-inventory contains duplicate entries']);
  });

  const dir = 'tests/test-inventory';
  const shard = dir + '/rules.test.ts.json';
  const other = dir + '/sub/other.test.ts.json';
  const passed = testOutcomes(report(root, both), root);
  const success = {status: 0, outcomes: passed};
  const widthIn = (file: string) => ({...passed[1], file, id: file + ' > width'});
  const read = (base: string, file: string) => fs.readFileSync(path.join(base, file), 'utf8');

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  test('round-trips nested shards, identical names across files and titles containing >', () => {
    const base = project({[shard]: ['old']});
    const tests = [{title: 'x > y', suites: ['suite']}, {title: 'Z'}];
    const first = report(base, tests).testResults[0];
    const second = {...first, name: path.join(base, 'tests/sub/other.test.ts')};
    const outcomes = testOutcomes({testResults: [first, second]}, base);
    const content = '[\n  "Z",\n  "suite > x > y"\n]\n';
    expect(inventoryShards(outcomes)).toEqual(new Map([
      ['tests/rules.test.ts', content], ['tests/sub/other.test.ts', content],
    ]));
    expect(updateInventory({status: 0, outcomes}, base)).toBe(0);
    expect(read(base, shard)).toBe(content);
    expect(read(base, other)).toBe(content);
    expect(readInventory(base)).toEqual({ids: outcomes.map(t => t.id).sort(), problems: []});
    expect(checkTestInventory(outcomes, base)).toBe(0);
  });

  test('rejects legacy, absent and non-directory inventories without secondary comparison errors', () => {
    const base = project({[shard]: ['old'], 'tests/test-inventory.json': []});
    expect(readInventory(base).problems).toEqual([expect.stringContaining('tests/test-inventory.json')]);
    expect(checkTestInventory(passed, base)).toBe(1);
    expect(console.error).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('Vitest run'));
    expect(readInventory(project()).problems).toEqual([expect.stringContaining('missing')]);
    expect(readInventory(project({[dir]: 'file'})).problems).toEqual([expect.stringContaining('directory')]);
  });

  test('rejects hidden files and directories, non-JSON files and invalid shard paths', () => {
    for (const entry of ['sub/notes.txt', '.hidden.test.ts.json', '.hidden/n.test.ts.json', 'sub/foo.json']) {
      const base = project({[dir + '/' + entry]: ['name']});
      expect(readInventory(base).problems).toEqual([expect.stringContaining(entry.split('/')[0])]);
      expect(updateInventory(success, base)).toBe(1);
      expect(fs.existsSync(path.join(base, shard))).toBe(false);
    }
  });

  test('never follows inventory symlinks when reading, writing or removing shards', () => {
    for (const link of [dir, dir + '/sub']) {
      const base = project({'target/other.test.ts.json': ['keep']});
      fs.mkdirSync(path.dirname(path.join(base, link)), {recursive: true});
      fs.symlinkSync(path.join(base, 'target'), path.join(base, link), 'junction');
      expect(readInventory(base).problems).toEqual([expect.stringMatching(/symlink/i)]);
      expect(updateInventory(success, base)).toBe(1);
      expect(read(base, 'target/other.test.ts.json')).toBe('["keep"]');
      expect(fs.existsSync(path.join(base, shard))).toBe(false);
    }
  });

  test('rejects malformed, non-string, blank, empty and duplicate shard entries', () => {
    for (const invalid of ['{', {}, [1], [''], ['  '], [], ['same', 'same']]) {
      const base = project({[shard]: invalid});
      const before = read(base, shard);
      expect(readInventory(base).problems).toEqual([expect.stringContaining(shard)]);
      expect(updateInventory(success, base)).toBe(1);
      expect(read(base, shard)).toBe(before);
    }
  });

  test('checks all target paths before writing any shard', () => {
    const base = project({[shard]: ['old']});
    fs.mkdirSync(path.join(base, other), {recursive: true});
    for (const file of ['tests/../outside.test.ts', 'tests/sub/other.test.ts', 'tests/a.test.ts > b.test.ts']) {
      expect(updateInventory({status: 0, outcomes: [...passed, widthIn(file)]}, base)).toBe(1);
      expect(read(base, shard)).toBe('["old"]');
    }
  });

  test('rejects malformed UTF-8 even inside an otherwise valid JSON string', () => {
    const base = project({[shard]: ['old']});
    const bytes = Buffer.from([0x5b, 0x22, 0xff, 0x22, 0x5d]);
    fs.writeFileSync(path.join(base, shard), bytes);
    expect(readInventory(base).problems).toEqual([expect.stringContaining(shard)]);
    expect(updateInventory(success, base)).toBe(1);
    expect(fs.readFileSync(path.join(base, shard))).toEqual(bytes);
  });

  test('returns exit code 1 for 256 update errors and reports every failure', () => {
    const base = project({[shard]: ['old']});
    const tests = Array.from({length: 256}, (_, i) => ({title: String(i), status: 'failed'}));
    expect(updateInventory({status: 0, outcomes: testOutcomes(report(base, tests), base)}, base)).toBe(1);
    expect(console.error).toHaveBeenCalledTimes(256);
    expect(read(base, shard)).toBe('["old"]');
  });

  test('rejects new shard file and directory collisions in either order before writing', () => {
    const base = project({[shard]: ['old']});
    const a = widthIn('tests/a.test.ts');
    const b = widthIn('tests/a.test.ts.json/b.test.ts');
    for (const pair of [[a, b], [b, a]]) {
      expect(updateInventory({status: 0, outcomes: [...passed, ...pair]}, base)).toBe(1);
      expect(read(base, shard)).toBe('["old"]');
      expect(fs.readdirSync(path.join(base, dir))).toEqual(['rules.test.ts.json']);
    }
  });

  test('checks existing shard files and their parents with lstat before updating', () => {
    const base = project({[other]: ['old']});
    const stat = vi.spyOn(fs, 'lstatSync');
    expect(updateInventory({status: 0, outcomes: [widthIn('tests/sub/other.test.ts')]}, base)).toBe(0);
    for (const file of [dir + '/sub', other]) {
      expect(stat).toHaveBeenCalledWith(path.join(base, file), {throwIfNoEntry: false});
    }
  });

  test('rejects mismatched casing when a target parent aliases an existing directory', () => {
    const base = project({[shard]: ['old'], [other]: ['keep']});
    const aliases = fs.existsSync(path.join(base, dir, 'Sub'));
    const outcomes = [...passed, widthIn('tests/Sub/new.test.ts')];
    expect(updateInventory({status: 0, outcomes}, base)).toBe(aliases ? 1 : 0);
    if (aliases) {
      expect(read(base, shard)).toBe('["old"]');
      expect(read(base, other)).toBe('["keep"]');
      expect(fs.existsSync(path.join(base, dir, 'sub/new.test.ts.json'))).toBe(false);
    } else {
      expect(checkTestInventory(outcomes, base)).toBe(0);
    }
  });

  test('refuses failed runs, missing or empty reports, non-passing and duplicate outcomes before mutations', () => {
    const base = project({[shard]: ['old'], [other]: ['keep']});
    for (const result of [
      {...success, status: 1}, {status: 0, outcomes: undefined}, {status: 0, outcomes: []},
      {status: 0, outcomes: [...passed, passed[0]]},
      ...['failed', 'skipped', 'todo'].map(status => ({status: 0, outcomes: [{...passed[0], status}]})),
    ]) {
      expect(updateInventory(result, base)).toBe(1);
      expect(read(base, shard)).toBe('["old"]');
      expect(read(base, other)).toBe('["keep"]');
    }
  });

  test('aborts all changes for an uncollected source and removes its shard only after deletion', () => {
    const source = 'tests/sub/other.test.ts';
    const base = project({[shard]: ['old'], [other]: ['keep'], [source]: '', [dir + '/gone.test.ts.json']: ['gone']});
    expect(updateInventory(success, base)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(source));
    expect(read(base, shard)).toBe('["old"]');
    expect(read(base, other)).toBe('["keep"]');
    expect(read(base, dir + '/gone.test.ts.json')).toBe('["gone"]');
    fs.unlinkSync(path.join(base, source));
    expect(updateInventory(success, base)).toBe(0);
    expect(fs.existsSync(path.join(base, other))).toBe(false);
    expect(fs.existsSync(path.join(base, dir + '/gone.test.ts.json'))).toBe(false);
    expect(readInventory(base)).toEqual({ids: inventory, problems: []});
  });

  test('does not rewrite unchanged LF or CRLF shards on subsequent updates', () => {
    const base = project({[shard]: ['old']});
    expect(updateInventory(success, base)).toBe(0);
    const write = vi.spyOn(fs, 'writeFileSync');
    expect(updateInventory(success, base)).toBe(0);
    expect(write).not.toHaveBeenCalled();
    const crlf = read(base, shard).replaceAll('\n', '\r\n');
    fs.writeFileSync(path.join(base, shard), crlf);
    write.mockClear();
    expect(updateInventory(success, base)).toBe(0);
    expect(write).not.toHaveBeenCalled();
    expect(read(base, shard)).toBe(crlf);
  });
});
