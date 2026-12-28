import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';

const ROOT = path.resolve(import.meta.dirname, '..');
export const PROPERTY_MANIFEST = 'tests/property-coverage.json';
export const TEST_INVENTORY_DIR = 'tests/test-inventory';
const LEGACY_TEST_INVENTORY = 'tests/test-inventory.json';
/** Every module here with runtime exports must classify each export in the manifest. */
export const PROPERTY_SCOPE = ['src/core/'] as const;
const UPDATE_HINT = 'If intended, run `npm run test:inventory` and explain the change in the PR.';

type Reasons = Record<string, string>;
type ModuleEntry = {property?: string[]; exempt?: Reasons; deferred?: Reasons};

const posix = (file: string) => file.split(path.sep).join('/');

function* files(root: string, dir: string): Generator<string> {
  const absolute = path.join(root, dir);
  if (!fs.existsSync(absolute)) return;
  for (const entry of fs.readdirSync(absolute, {withFileTypes: true})) {
    const file = path.posix.join(dir, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') yield* files(root, file);
    else if (entry.isFile()) yield file;
  }
}

function parse(root: string, file: string) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap(element => ts.isBindingElement(element) ? bindingNames(element.name) : []);
}

const exported = (node: ts.Node) =>
  ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
const isDefault = (node: ts.Node) =>
  ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword);

/** Value exports only. Types and interfaces need no property test. */
export function runtimeExports(root: string, file: string): {names: string[]; problems: string[]} {
  const names: string[] = [];
  const problems: string[] = [];
  for (const statement of parse(root, file).statements) {
    if (ts.isVariableStatement(statement) && exported(statement)) {
      for (const declaration of statement.declarationList.declarations) names.push(...bindingNames(declaration.name));
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) &&
      exported(statement)) {
      names.push(isDefault(statement) ? 'default' : statement.name?.text ?? 'default');
    } else if (ts.isExportAssignment(statement)) {
      names.push('default');
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      if (!statement.exportClause) problems.push(`${file}: \`export *\` hides which exports need a property test; list them`);
      else if (ts.isNamespaceExport(statement.exportClause)) names.push(statement.exportClause.name.text);
      else for (const element of statement.exportClause.elements) if (!element.isTypeOnly) names.push(element.name.text);
    }
  }
  return {names, problems};
}

/** Parse test files together so each name resolves to its own scope. Imports stay unresolved. */
export function testProgram(root: string, testFiles: readonly string[]) {
  return ts.createProgram(testFiles.map(file => path.join(root, file)), {
    noResolve: true, noLib: true, types: [], noEmit: true, allowImportingTsExtensions: true,
  });
}

/** The import a declaration binds. `name` is the imported export, or undefined for a namespace. */
function importOf(declaration: ts.Declaration): {specifier: string; name: string | undefined} | undefined {
  let clause: ts.ImportClause;
  let name: string | undefined;
  if (ts.isImportSpecifier(declaration)) {
    if (declaration.isTypeOnly) return;
    clause = declaration.parent.parent;
    name = (declaration.propertyName ?? declaration.name).text;
  } else if (ts.isNamespaceImport(declaration)) {
    clause = declaration.parent;
  } else if (ts.isImportClause(declaration)) {
    clause = declaration;
    name = 'default';
  } else {
    return;
  }
  const specifier = clause.parent.moduleSpecifier;
  if (clause.isTypeOnly || !ts.isStringLiteral(specifier)) return;
  return {specifier: specifier.text, name};
}

/**
 * Map module path to the exports that some fast-check run reaches. A run is an `fc.assert` or `fc.check`
 * call. Its arguments count, and so do the local functions and constants they use, transitively.
 * Names resolve by scope, so a parameter that shadows an import does not count.
 */
export function propertyReferences(program: ts.Program, root: string, file: string): Map<string, Set<string>> {
  const source = program.getSourceFile(path.join(root, file));
  if (!source) throw new Error(`${file} is not part of the test program`);
  const checker = program.getTypeChecker();
  const declarations = (node: ts.Node) => {
    const symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
    return symbol?.declarations ?? [];
  };
  const fastCheck = (node: ts.Node) => declarations(node).map(importOf).find(i => i?.specifier === 'fast-check');
  const runner = (callee: ts.Expression) => {
    if (ts.isPropertyAccessExpression(callee)) {
      // `fc.assert` through a default or namespace import of fast-check.
      const binding = fastCheck(callee.expression);
      return !!binding && (binding.name === undefined || binding.name === 'default') &&
        ['assert', 'check'].includes(callee.name.text);
    }
    if (ts.isIdentifier(callee)) {
      const name = fastCheck(callee)?.name;
      return name === 'assert' || name === 'check';
    }
    return false;
  };

  const runs: ts.Node[] = [];
  const index = (node: ts.Node) => {
    if (ts.isCallExpression(node) && runner(node.expression)) runs.push(...node.arguments);
    ts.forEachChild(node, index);
  };
  index(source);

  const covered = new Map<string, Set<string>>();
  const mark = (specifier: string, name: string) => {
    if (!specifier.startsWith('.')) return;
    const module = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
    covered.set(module, (covered.get(module) ?? new Set()).add(name));
  };
  const seen = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node)) {
      for (const binding of declarations(node.expression).map(importOf)) {
        if (binding && binding.name === undefined) mark(binding.specifier, node.name.text);
      }
      return visit(node.expression);
    }
    if (ts.isIdentifier(node)) {
      for (const declaration of declarations(node)) {
        const binding = importOf(declaration);
        if (binding?.name !== undefined) mark(binding.specifier, binding.name);
        if ((ts.isVariableDeclaration(declaration) || ts.isFunctionDeclaration(declaration)) &&
          declaration.getSourceFile() === source && !seen.has(declaration)) {
          seen.add(declaration);
          ts.forEachChild(declaration, visit);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const node of runs) visit(node);
  return covered;
}

function readManifest(root: string): {modules: Record<string, ModuleEntry>; problems: string[]} {
  const file = path.join(root, PROPERTY_MANIFEST);
  if (!fs.existsSync(file)) return {modules: {}, problems: [`${PROPERTY_MANIFEST} missing`]};
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return {modules: {}, problems: [`${PROPERTY_MANIFEST} is not valid JSON: ${String(error)}`]};
  }
  const modules = (data as {modules?: unknown})?.modules;
  if (!modules || typeof modules !== 'object' || Array.isArray(modules)) {
    return {modules: {}, problems: [`${PROPERTY_MANIFEST} must contain a "modules" object`]};
  }
  const problems: string[] = [];
  for (const [module, entry] of Object.entries(modules as Record<string, unknown>)) {
    const {property = [], exempt = {}, deferred = {}, ...extra} = (entry ?? {}) as Record<string, unknown>;
    if (Object.keys(extra).length) problems.push(`${module}: unknown manifest fields ${Object.keys(extra).join(', ')}`);
    if (!Array.isArray(property) || property.some(name => typeof name !== 'string')) {
      problems.push(`${module}: "property" must be a list of export names`);
    }
    for (const [field, reasons] of [['exempt', exempt], ['deferred', deferred]] as const) {
      if (!reasons || typeof reasons !== 'object' || Array.isArray(reasons) ||
        Object.values(reasons).some(reason => typeof reason !== 'string' || !reason.trim())) {
        problems.push(`${module}: "${field}" must map each export name to a non-empty reason`);
      }
    }
  }
  return {modules: modules as Record<string, ModuleEntry>, problems};
}

export type PropertyCoverage = {problems: string[]; property: number; exempt: number; deferred: number};

/** Every runtime export in scope is property-tested, exempt with a reason, or explicitly deferred. */
export function findPropertyCoverageProblems(root = ROOT): PropertyCoverage {
  const {modules, problems} = readManifest(root);
  const result: PropertyCoverage = {problems, property: 0, exempt: 0, deferred: 0};
  if (problems.length) return result;

  for (const scope of PROPERTY_SCOPE) {
    for (const file of files(root, scope.replace(/\/$/, ''))) {
      if (!/\.(?:[cm]?ts|tsx)$/.test(file) || /\.d\.[cm]?ts$/.test(file) || Object.hasOwn(modules, file)) continue;
      const {names, problems: unsupported} = runtimeExports(root, file);
      problems.push(...unsupported);
      if (names.length) problems.push(`${file}: runtime exports ${names.join(', ')} are not listed in ${PROPERTY_MANIFEST}`);
    }
  }

  const references = new Map<string, Set<string>>();
  const testFiles = [...files(root, 'tests')].filter(file => file.endsWith('.test.ts'));
  const program = testProgram(root, testFiles);
  for (const file of testFiles) {
    for (const [module, names] of propertyReferences(program, root, file)) {
      references.set(module, new Set([...references.get(module) ?? [], ...names]));
    }
  }

  for (const [module, entry] of Object.entries(modules)) {
    if (!fs.statSync(path.join(root, module), {throwIfNoEntry: false})?.isFile()) {
      problems.push(`${module}: listed in ${PROPERTY_MANIFEST} but the file does not exist`);
      continue;
    }
    const {names, problems: unsupported} = runtimeExports(root, module);
    problems.push(...unsupported);
    const categories = [
      ['property', entry.property ?? []],
      ['exempt', Object.keys(entry.exempt ?? {})],
      ['deferred', Object.keys(entry.deferred ?? {})],
    ] as const;
    const listed = new Map<string, string>();
    for (const [category, list] of categories) {
      for (const name of list) {
        if (listed.has(name)) problems.push(`${module}#${name}: listed as both ${listed.get(name)} and ${category}`);
        listed.set(name, category);
        if (!names.includes(name)) problems.push(`${module}#${name}: listed as ${category} but no longer exported`);
      }
      result[category] += list.length;
    }
    for (const name of names) {
      if (!listed.has(name)) problems.push(`${module}#${name}: export is not classified as property, exempt or deferred`);
    }
    for (const name of entry.property ?? []) {
      if (!references.get(module)?.has(name)) {
        problems.push(`${module}#${name}: listed as property but no fast-check run in tests/ reaches it`);
      }
    }
  }
  return result;
}

export type TestOutcome = {file: string; name: string; id: string; status: string};
type VitestReport = {testResults: {name: string; assertionResults: {ancestorTitles: string[]; title: string; status: string}[]}[]};

/** Identify tests by repository file, suites and title. */
export function testOutcomes(report: VitestReport, root = ROOT): TestOutcome[] {
  return report.testResults.flatMap(file => {
    const relative = posix(path.relative(root, file.name));
    return file.assertionResults.map(test => {
      const name = [...test.ancestorTitles, test.title].join(' > ');
      return {file: relative, name, id: `${relative} > ${name}`, status: test.status};
    });
  });
}

/** The collected tests must match the committed inventory exactly, and every test must pass. */
export function findInventoryProblems(expected: readonly string[], outcomes: readonly TestOutcome[]): string[] {
  const problems: string[] = [];
  const listed = new Set(expected);
  if (listed.size !== expected.length) problems.push(`${TEST_INVENTORY_DIR} contains duplicate entries`);
  const statuses = new Map<string, string[]>();
  for (const {id, status} of outcomes) statuses.set(id, [...statuses.get(id) ?? [], status]);
  for (const [id, list] of statuses) {
    if (list.length > 1) problems.push(`duplicate test name (${list.length}x), rename one: ${id}`);
    const failed = list.findIndex(status => status !== 'passed');
    if (failed !== -1) problems.push(`test did not pass (${list[failed]}): ${id}`);
    else if (!listed.has(id)) problems.push(`test not in ${TEST_INVENTORY_DIR}: ${id}`);
  }
  for (const id of listed) if (!statuses.has(id)) problems.push(`test missing from the Vitest run: ${id}`);
  return problems;
}

function validPart(part: string): boolean {
  return !!part && !part.startsWith('.') && !part.includes('\0') && !/[\\:>]/.test(part);
}

function validTestFile(file: string): boolean {
  return file.startsWith('tests/') && file.endsWith('.test.ts') &&
    file.split('/').every(validPart);
}

const shardPath = (file: string) => `${TEST_INVENTORY_DIR}/${file.slice('tests/'.length)}.json`;

/** Key by the original file so titles and suites never need to be parsed back out of an ID. */
export function inventoryShards(outcomes: readonly TestOutcome[]): Map<string, string> {
  const groups = new Map<string, string[]>();
  for (const {file, name} of outcomes) {
    const names = groups.get(file) ?? [];
    names.push(name);
    groups.set(file, names);
  }
  return new Map([...groups].map(([file, names]) => [file, JSON.stringify(names.sort(), null, 2) + '\n']));
}

function readShard(text: string): string[] {
  const names: unknown = JSON.parse(text);
  if (!Array.isArray(names) || !names.length || names.some(name => typeof name !== 'string' || !name.trim())) {
    throw new Error('expected a non-empty array of non-blank test names');
  }
  if (new Set(names).size !== names.length) throw new Error('duplicate entries');
  return names;
}

/** Unlike discovery of test sources, every entry in the inventory must be accounted for. */
function scanInventory(root: string) {
  const ids: string[] = [];
  const problems: string[] = [];
  const shards = new Map<string, string>();
  const result = {ids, problems, shards};
  const stat = (file: string) => fs.lstatSync(path.join(root, file), {throwIfNoEntry: false});
  if (stat('tests')?.isSymbolicLink()) {
    problems.push('tests must not be a symlink');
    return result;
  }
  if (stat(LEGACY_TEST_INVENTORY)) problems.push(`remove legacy inventory ${LEGACY_TEST_INVENTORY}`);
  const directory = stat(TEST_INVENTORY_DIR);
  if (!directory) problems.push(`${TEST_INVENTORY_DIR} missing`);
  else if (directory.isSymbolicLink()) problems.push(`${TEST_INVENTORY_DIR} must not be a symlink`);
  else if (!directory.isDirectory()) problems.push(`${TEST_INVENTORY_DIR} must be a directory`);
  else visit('');
  ids.sort();
  return result;

  function visit(relative: string) {
    for (const entry of fs.readdirSync(path.join(root, TEST_INVENTORY_DIR, relative), {withFileTypes: true})) {
      const child = path.posix.join(relative, entry.name);
      const file = `${TEST_INVENTORY_DIR}/${child}`;
      if (entry.isSymbolicLink()) problems.push(`${file}: symlinks are not allowed`);
      else if (!validPart(entry.name)) problems.push(`${file}: hidden or invalid path component`);
      else if (entry.isDirectory()) visit(child);
      else if (!entry.isFile() || !child.endsWith('.json')) problems.push(`${file}: expected a JSON shard`);
      else {
        const source = 'tests/' + child.slice(0, -'.json'.length);
        if (!validTestFile(source)) {
          problems.push(`${file}: invalid test source path ${source}`);
          continue;
        }
        try {
          const text = new TextDecoder('utf-8', {fatal: true}).decode(fs.readFileSync(path.join(root, file)));
          for (const name of readShard(text)) ids.push(`${source} > ${name}`);
          shards.set(source, text.replaceAll('\r\n', '\n'));
        } catch (error) {
          problems.push(`${file}: ${String(error)}`);
        }
      }
    }
  }
}

export function readInventory(root = ROOT): {ids: string[]; problems: string[]} {
  const {ids, problems} = scanInventory(root);
  return {ids, problems};
}

/** Run the whole Vitest suite once and return its status with the collected tests. */
export function runVitest(root = ROOT): {status: number; outcomes: TestOutcome[] | undefined} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronomind-vitest-'));
  try {
    const report = path.join(dir, 'report.json');
    const program = path.join(root, 'node_modules', 'vitest/vitest.mjs');
    const args = ['run', '--reporter=default', '--reporter=json', '--outputFile.json=' + report];
    console.log('Running:', program, ...args);
    const result = spawnSync(process.execPath, [program, ...args], {cwd: root, stdio: 'inherit'});
    if (result.error) throw result.error;
    const outcomes = fs.existsSync(report) ? testOutcomes(JSON.parse(fs.readFileSync(report, 'utf8')), root) : undefined;
    return {status: result.status ?? 1, outcomes};
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

export function checkPropertyCoverage(root = ROOT): number {
  const {problems, property, exempt, deferred} = findPropertyCoverageProblems(root);
  for (const problem of problems) console.error('[property-check] FAIL:', problem);
  if (!problems.length) console.log(`[property-check] ${property} property-tested, ${exempt} exempt, ${deferred} deferred exports`);
  return problems.length;
}

function reportProblems(problems: string[]): number {
  for (const problem of problems) console.error('[test-inventory] FAIL:', problem);
  return problems.length;
}

export function checkTestInventory(outcomes: readonly TestOutcome[] | undefined, root = ROOT): number {
  const {ids, problems} = readInventory(root);
  if (problems.length) return reportProblems(problems);
  if (!outcomes) return reportProblems(['Vitest wrote no JSON report']);
  const count = reportProblems(findInventoryProblems(ids, outcomes));
  if (count) console.error('[test-inventory]', UPDATE_HINT);
  else console.log(`[test-inventory] ${outcomes.length} tests match ${TEST_INVENTORY_DIR}`);
  return count;
}

/** A missing component proves deletion. A symlink or an inaccessible path does not. */
function sourceMissing(root: string, file: string): boolean {
  let current = root;
  for (const part of file.split('/')) {
    current = path.join(current, part);
    const entry = fs.lstatSync(current, {throwIfNoEntry: false});
    if (!entry) return true;
    if (entry.isSymbolicLink()) return false;
  }
  return false;
}

/** Check each path from the top down, including parents that are only planned so far. */
function targetProblem(root: string, files: Iterable<string>, shards: Map<string, string>): string | undefined {
  const planned = new Map<string, {path: string; directory: boolean}>();
  for (const file of files) {
    const target = shardPath(file);
    let current = '';
    for (const part of target.split('/')) {
      const parent = current;
      current = path.posix.join(parent, part);
      const directory = current !== target;
      const key = process.platform === 'win32' ? current.toLowerCase() : current;
      const previous = planned.get(key);
      if (previous && (previous.directory !== directory || previous.path !== current)) {
        return `${target}: conflicting shard paths at ${previous.path}`;
      }
      if (previous) continue;
      const entry = fs.lstatSync(path.join(root, current), {throwIfNoEntry: false});
      if (entry?.isSymbolicLink()) return `${current}: symlinks are not allowed`;
      if (entry && (directory ? !entry.isDirectory() : !entry.isFile() || !shards.has(file))) {
        return `${current}: shard path already occupied`;
      }
      if (entry && directory && !fs.readdirSync(path.join(root, parent)).includes(part)) {
        return `${current}: directory casing differs from disk`;
      }
      planned.set(key, {path: current, directory});
    }
  }
}

export function updateInventory(result: ReturnType<typeof runVitest>, root = ROOT): 0 | 1 {
  return applyInventory(result, root) ? 1 : 0;
}

/** Validate the entire run and all prospective removals before the first mutation. */
function applyInventory({status, outcomes}: ReturnType<typeof runVitest>, root: string): number {
  if (status !== 0) return reportProblems([`Vitest exited with status ${status}`]);
  if (!outcomes) return reportProblems(['Vitest wrote no JSON report']);
  if (!outcomes.length) return reportProblems(['Vitest collected no tests']);
  const after = new Set(outcomes.map(test => test.id));
  const invalid = findInventoryProblems([...after], outcomes);
  for (const {file, name} of outcomes) {
    if (!validTestFile(file) || !name.trim()) invalid.push(`invalid test file or name: ${file} > ${name}`);
  }
  if (invalid.length) return reportProblems(invalid);

  const {ids, problems, shards} = scanInventory(root);
  if (problems.length) return reportProblems(problems);
  const targets = inventoryShards(outcomes);
  const conflict = targetProblem(root, targets.keys(), shards);
  if (conflict) return reportProblems([conflict]);
  const removals: string[] = [];
  for (const file of shards.keys()) {
    if (targets.has(file)) continue;
    if (sourceMissing(root, file)) removals.push(file);
    else problems.push(`no tests collected for existing source ${file}; refusing to delete ${shardPath(file)}`);
  }
  if (problems.length) return reportProblems(problems);

  const before = new Set(ids);
  for (const id of [...after].sort()) if (!before.has(id)) console.log('[test-inventory] + ' + id);
  for (const id of before) if (!after.has(id)) console.log('[test-inventory] - ' + id);
  let written = 0;
  for (const [file, content] of targets) {
    if (shards.get(file) === content) continue;
    const target = path.join(root, shardPath(file));
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, content);
    written++;
  }
  for (const file of removals) fs.unlinkSync(path.join(root, shardPath(file)));
  console.log(`[test-inventory] ${after.size} tests, wrote ${written} shards, deleted ${removals.length} shards`);
  return 0;
}

if (import.meta.main) {
  if (process.argv.includes('--update')) process.exitCode = updateInventory(runVitest());
  else process.exitCode = checkPropertyCoverage() ? 1 : 0;
}
