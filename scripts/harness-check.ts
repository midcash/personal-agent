import fs from 'node:fs';
import path from 'node:path';
import remarkParse from 'remark-parse';
import {unified} from 'unified';
import {parse as parseYaml} from 'yaml';
import {renderSchemaDoc, SCHEMA_DOC_REL} from './generate-schema-doc.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const markdownParser = unified().use(remarkParse);

export const DESKTOP_ENTRY_FILES = ['desktop/main.mjs', 'desktop/preload.cjs'] as const;

export const DURABLE_MVP_LAYERS: Readonly<Record<string, number>> = {
  'calendar-time.ts': 0,
  'env.ts': 0,
  'documents.ts': 0,
  'personal-store.ts': 1,
  'models.ts': 1,
  'calendar.ts': 2,
  'web-tools.ts': 2,
  'ego-tool.ts': 2,
  'agent.ts': 3,
  'http.ts': 3,
  'server.ts': 3,
};

const REPO_PREFIXES = [
  'docs/', 'durable_mvp/', 'scripts/', 'tests/', 'verification/',
  'desktop/', '.agents/', '.github/', 'travel_agent/',
] as const;

const LIVE_DOC_ROOT_FILES = [
  'README.md', 'AGENTS.md', 'ARCHITECTURE.md', 'CONTEXT.md', 'REVIEW.md',
  'verification/durable-mvp/README.md', 'desktop/README.md',
] as const;

const VALID_TRIGGERS = new Set(['always_on', 'model_decision', 'glob', 'manual']);

interface MdNode {
  type?: string;
  url?: string;
  value?: string;
  children?: MdNode[];
}

const toPosix = (p: string): string => p.replace(/\\/g, '/');
const isFile = (p: string): boolean => fs.existsSync(p) && fs.statSync(p).isFile();
const isDir = (p: string): boolean => fs.existsSync(p) && fs.statSync(p).isDirectory();
const readUtf8 = (p: string): string => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');

function walkFiles(dir: string, predicate: (rel: string) => boolean, baseDir = dir): string[] {
  if (!isDir(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, predicate, baseDir));
    else if (entry.isFile() && predicate(toPosix(path.relative(baseDir, full)))) out.push(full);
  }
  return out.sort();
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = toPosix(path.relative(path.resolve(root), path.resolve(candidate)));
  return rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);
}

function collectLiveDocs(root: string): {rel: string; checkBackticks: boolean}[] {
  const seen = new Set<string>();
  const docs: {rel: string; checkBackticks: boolean}[] = [];
  const add = (rel: string, checkBackticks: boolean) => {
    const norm = toPosix(rel);
    if (!seen.has(norm) && isFile(path.join(root, norm))) {
      seen.add(norm);
      docs.push({rel: norm, checkBackticks});
    }
  };
  const addDirectMd = (dirRel: string, checkBackticks: boolean) => {
    const dir = path.join(root, dirRel);
    if (!isDir(dir)) return;
    for (const e of fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isFile() && e.name.endsWith('.md')) add(`${dirRel}/${e.name}`, checkBackticks);
    }
  };

  for (const rel of LIVE_DOC_ROOT_FILES) add(rel, true);
  addDirectMd('docs', true);
  addDirectMd('docs/adr', false);
  addDirectMd('.agents/rules', true);
  for (const full of walkFiles(
    path.join(root, '.agents/skills'),
    rel => path.posix.basename(rel) === 'SKILL.md' || /(^|\/)references\/[^/]+\.md$/.test(rel),
  )) {
    add(path.relative(root, full), true);
  }
  return docs;
}

function walkMdast(node: MdNode, visit: (n: MdNode) => void): void {
  visit(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) walkMdast(child, visit);
  }
}

function checkLiveDocDeadLinks(root: string, problems: string[]): void {
  for (const {rel, checkBackticks} of collectLiveDocs(root)) {
    const fullPath = path.join(root, rel);
    const docDir = path.dirname(fullPath);
    const body = readUtf8(fullPath).replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
    const tree = markdownParser.parse(body) as unknown as MdNode;
    const seenLinks = new Set<string>();
    const seenTokens = new Set<string>();

    walkMdast(tree, node => {
      if ((node.type === 'link' || node.type === 'definition') && typeof node.url === 'string') {
        const raw = node.url.trim();
        if (!raw || /^(?:https?:\/\/|mailto:|#)/i.test(raw) || /^[A-Za-z]:/.test(raw) || raw.includes('\\')) return;
        const clean = raw.split(/[#?]/, 1)[0].trim();
        if (!clean || /[*<>{}]/.test(clean) || seenLinks.has(clean)) return;
        seenLinks.add(clean);

        const cleanNoDot = clean.replace(/^\.\//, '');
        const relCandidate = path.resolve(docDir, clean);
        const relFromRoot = toPosix(path.relative(path.resolve(root), relCandidate));
        if (
          cleanNoDot === 'travel_agent' || cleanNoDot.startsWith('travel_agent/') ||
          cleanNoDot.includes('/travel_agent/') || relFromRoot === 'travel_agent' ||
          relFromRoot.startsWith('travel_agent/')
        ) {
          problems.push(`${rel}: dead link to retired travel_agent path "${raw}". Fix: remove or update the reference to an active file.`);
          return;
        }
        const rootCandidate = path.resolve(root, clean);
        const existsRel = isInsideRoot(root, relCandidate) && fs.existsSync(relCandidate);
        const existsRoot = REPO_PREFIXES.some(p => clean.startsWith(p)) && isInsideRoot(root, rootCandidate) && fs.existsSync(rootCandidate);
        if (!existsRel && !existsRoot) {
          problems.push(`${rel}: dead markdown link "${raw}". Fix: update the link target to an existing file or remove it.`);
        }
      } else if (checkBackticks && node.type === 'inlineCode' && typeof node.value === 'string') {
        const raw = node.value.trim();
        if (!raw || /^(?:https?:\/\/|mailto:)/i.test(raw) || /^[A-Za-z]:/.test(raw) || raw.includes('\\') || /[*<>{}]/.test(raw)) return;
        if (!REPO_PREFIXES.some(p => raw.startsWith(p))) return;
        let clean = raw.split(/[#?]/, 1)[0].trim();
        if (clean.endsWith('/')) clean = clean.slice(0, -1);
        if (!clean || seenTokens.has(clean)) return;
        seenTokens.add(clean);

        if (clean === 'travel_agent' || clean.startsWith('travel_agent/')) {
          problems.push(`${rel}: dead inline path to retired "${raw}". Fix: remove or replace the retired travel_agent/ reference.`);
          return;
        }
        if (clean === 'durable_mvp/dist' || clean.startsWith('durable_mvp/dist/')) return;
        const resolved = path.resolve(root, clean);
        if (!isInsideRoot(root, resolved) || !fs.existsSync(resolved)) {
          problems.push(`${rel}: dead inline path reference "${raw}". Fix: update or remove the missing repository path.`);
        }
      }
    });
  }
}

function checkAgentsMdSize(root: string, problems: string[]): void {
  const agentsPath = path.join(root, 'AGENTS.md');
  if (!isFile(agentsPath)) {
    problems.push('AGENTS.md is missing. Fix: move module-specific guidance into .agents/rules/ or docs/ to keep AGENTS.md <= 120 lines.');
    return;
  }
  const text = readUtf8(agentsPath);
  const lineCount = text === '' ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length;
  if (lineCount > 120) {
    problems.push(`AGENTS.md has ${lineCount} lines (max 120). Fix: move module-specific guidance into .agents/rules/ or docs/ to keep AGENTS.md <= 120 lines.`);
  }
}

function parseFrontmatterYaml(text: string): {ok: true; doc: Record<string, unknown>} | {ok: false; error: string} {
  const norm = text.replace(/\r\n/g, '\n');
  if (!norm.startsWith('---\n')) return {ok: false, error: 'missing leading YAML frontmatter block (---)'};
  const endMatch = norm.slice(4).match(/\n---(?:\n|$)/);
  if (!endMatch || endMatch.index === undefined) return {ok: false, error: 'unterminated YAML frontmatter block'};
  try {
    const parsed: unknown = parseYaml(norm.slice(4, 4 + endMatch.index));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {ok: false, error: 'YAML frontmatter must be a key-value mapping'};
    }
    return {ok: true, doc: parsed as Record<string, unknown>};
  } catch (error) {
    return {ok: false, error: `invalid YAML frontmatter (${error instanceof Error ? error.message : String(error)})`};
  }
}

function checkAgentsConfig(root: string, problems: string[]): void {
  const rulesDir = path.join(root, '.agents/rules');
  if (isDir(rulesDir)) {
    for (const e of fs.readdirSync(rulesDir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isFile() || !e.name.endsWith('.md')) continue;
      const rel = `.agents/rules/${e.name}`;
      const parsed = parseFrontmatterYaml(readUtf8(path.join(rulesDir, e.name)));
      if (!parsed.ok) {
        problems.push(`${rel}: ${parsed.error}. Fix: add valid YAML frontmatter with snake_case trigger (always_on, model_decision, glob, or manual).`);
        continue;
      }
      const {doc} = parsed;
      const camelKey = Object.keys(doc).find(k => /[A-Z]/.test(k));
      if (camelKey) {
        problems.push(`${rel}: frontmatter key "${camelKey}" uses camelCase. Fix: use snake_case frontmatter keys (trigger, globs, description).`);
      }
      const trigger = typeof doc.trigger === 'string' ? doc.trigger.trim() : '';
      if (!VALID_TRIGGERS.has(trigger)) {
        problems.push(`${rel}: invalid or missing frontmatter trigger "${trigger}". Fix: set trigger to always_on, model_decision, glob, or manual (snake_case).`);
        continue;
      }
      if ('glob' in doc) {
        problems.push(`${rel}: frontmatter key "glob" is not supported. Fix: use "globs" (plural), not "glob", in YAML frontmatter.`);
      }
      if (trigger === 'glob') {
        if (Array.isArray(doc.globs)) {
          problems.push(`${rel}: frontmatter "globs" uses a YAML list. Fix: write globs as a single comma-separated string, e.g. globs: "**/durable_mvp/*.ts".`);
        } else {
          const globsRaw = typeof doc.globs === 'string' ? doc.globs.trim() : '';
          if (!globsRaw) {
            if (!('glob' in doc)) problems.push(`${rel}: rule with trigger "glob" is missing globs. Fix: add non-empty globs in YAML frontmatter.`);
          } else {
            for (const rawSeg of globsRaw.split(',')) {
              const seg = rawSeg.trim();
              if (!seg) {
                problems.push(`${rel}: frontmatter globs contains an empty segment ("${globsRaw}"). Fix: remove trailing or duplicate commas in globs.`);
                continue;
              }
              if (seg.includes('\\')) problems.push(`${rel}: frontmatter glob "${seg}" contains a backslash. Fix: use forward slashes "/" in globs, e.g. "**/durable_mvp/*.ts".`);
              if (/[{}]/.test(seg)) problems.push(`${rel}: frontmatter glob "${seg}" uses brace expansion. Fix: expand brace patterns into comma-separated globs, e.g. "**/*.ts, **/*.tsx".`);
              if (seg.includes('/') && !seg.startsWith('**/') && !seg.startsWith('/') && !/^[A-Za-z]:/.test(seg)) {
                problems.push(`${rel}: frontmatter glob "${seg}" is missing "**/". Fix: Antigravity matches globs against absolute paths; prefix workspace-relative paths with "**/", e.g. "**/durable_mvp/*.ts".`);
              }
            }
          }
        }
      }
      if (trigger === 'model_decision' && (typeof doc.description !== 'string' || !doc.description.trim())) {
        problems.push(`${rel}: rule with trigger "model_decision" is missing description. Fix: add non-empty description in YAML frontmatter.`);
      }
    }
  }

  for (const full of walkFiles(path.join(root, '.agents/skills'), rel => path.posix.basename(rel) === 'SKILL.md')) {
    const rel = toPosix(path.relative(root, full));
    const parsed = parseFrontmatterYaml(readUtf8(full));
    if (!parsed.ok) {
      problems.push(`${rel}: ${parsed.error}. Fix: add YAML frontmatter with lowercase-hyphenated name and non-empty description.`);
      continue;
    }
    const skillName = typeof parsed.doc.name === 'string' ? parsed.doc.name.trim() : '';
    if (!skillName || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skillName)) {
      problems.push(`${rel}: invalid or missing skill name "${skillName}". Fix: set a non-empty lowercase-hyphenated name in SKILL.md frontmatter.`);
    }
    if (typeof parsed.doc.description !== 'string' || !parsed.doc.description.trim()) {
      problems.push(`${rel}: missing skill description. Fix: add a non-empty description in SKILL.md frontmatter.`);
    }
  }

  const hooksPath = path.join(root, '.agents/hooks.json');
  if (!isFile(hooksPath)) {
    problems.push('.agents/hooks.json is missing. Fix: create .agents/hooks.json with valid hook handlers.');
    return;
  }
  let hooksJson: unknown;
  try {
    hooksJson = JSON.parse(readUtf8(hooksPath));
  } catch (error) {
    problems.push(`.agents/hooks.json failed JSON parse (${error instanceof Error ? error.message : String(error)}). Fix: restore valid JSON in .agents/hooks.json.`);
    return;
  }
  if (!hooksJson || typeof hooksJson !== 'object' || Array.isArray(hooksJson)) {
    problems.push('.agents/hooks.json must parse to a JSON object. Fix: ensure top-level .agents/hooks.json is a JSON object.');
    return;
  }
  const commands: string[] = [];
  const collectCmds = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(collectCmds); return; }
    const rec = node as Record<string, unknown>;
    if (typeof rec.command === 'string') commands.push(rec.command);
    Object.values(rec).forEach(collectCmds);
  };
  collectCmds(hooksJson);

  const agentsDir = path.join(root, '.agents');
  for (const cmd of commands) {
    for (const m of cmd.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
      const rawToken = m[1] ?? m[2] ?? m[3] ?? '';
      const token = toPosix(rawToken);
      if (!token || token.startsWith('-')) continue;
      if (!(token.startsWith('./') || token.startsWith('../') || (token.includes('/') && /\.(?:[cm]?[jt]s|sh|ps1|py)$/i.test(token)))) continue;
      const resolved = path.resolve(agentsDir, token);
      if (!isFile(resolved)) {
        problems.push(`.agents/hooks.json command "${cmd}" references missing script "${rawToken}" (resolved "${toPosix(path.relative(root, resolved))}"). Fix: create the script or fix the path relative to .agents/.`);
      }
    }
  }
}

function checkLayerRegistration(root: string, problems: string[]): void {
  const serverDir = path.join(root, 'durable_mvp');
  if (!isDir(serverDir)) return;
  for (const e of fs.readdirSync(serverDir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') && !(e.name in DURABLE_MVP_LAYERS)) {
      problems.push(`durable_mvp/${e.name} has no assigned layer. Fix: assign its layer in ARCHITECTURE.md, .dependency-cruiser.mjs, and scripts/harness-check.ts.`);
    }
  }
}

function checkSchemaDocFreshness(root: string, problems: string[]): void {
  let expected: string;
  try {
    expected = renderSchemaDoc(root);
  } catch (error) {
    problems.push(`Cannot render schema doc (${error instanceof Error ? error.message : String(error)}). Fix: restore SCHEMA_SQL and window constants in durable_mvp/personal-store.ts and run npm run docs:generate.`);
    return;
  }
  const schemaDocPath = path.join(root, SCHEMA_DOC_REL);
  if (!isFile(schemaDocPath)) {
    problems.push(`${SCHEMA_DOC_REL} is missing. Fix: run npm run docs:generate.`);
  } else if (readUtf8(schemaDocPath).replace(/\r\n/g, '\n') !== expected) {
    problems.push(`${SCHEMA_DOC_REL} is out of date. Fix: run npm run docs:generate.`);
  }
}

function checkDesktopAndHtmlCss(root: string, problems: string[]): void {
  for (const rel of DESKTOP_ENTRY_FILES) {
    if (!isFile(path.join(root, rel))) {
      problems.push(`missing desktop entrypoint ${rel}. Fix: restore missing desktop entrypoint ${rel}.`);
    }
  }
  const durableDir = path.join(root, 'durable_mvp');
  if (!isDir(durableDir)) return;
  for (const e of fs.readdirSync(durableDir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isFile() || (!e.name.endsWith('.html') && !e.name.endsWith('.css'))) continue;
    const match = readUtf8(path.join(durableDir, e.name)).match(/https?:\/\/\S*/i);
    if (match) {
      problems.push(`durable_mvp/${e.name} contains external URL "${match[0]}". Fix: bundle or vendor assets locally instead of referencing external URLs.`);
    }
  }
}

/** Run doc, config, schema freshness, layer membership, and HTML/CSS harness checks under root. */
export function findHarnessProblems(root = ROOT): string[] {
  const problems: string[] = [];
  checkLiveDocDeadLinks(root, problems);
  checkAgentsMdSize(root, problems);
  checkAgentsConfig(root, problems);
  checkLayerRegistration(root, problems);
  checkSchemaDocFreshness(root, problems);
  checkDesktopAndHtmlCss(root, problems);
  return problems;
}

/** Print harness problems and return failure count. */
export function checkHarness(root = ROOT): number {
  const problems = findHarnessProblems(root);
  for (const problem of problems) console.log('[harness-check] FAIL: ' + problem);
  return problems.length;
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  const actual = fs.realpathSync(process.argv[1]);
  const current = fs.realpathSync(import.meta.filename);
  return process.platform === 'win32' ? actual.toLowerCase() === current.toLowerCase() : actual === current;
}

if (isMainModule()) {
  process.exitCode = checkHarness() === 0 ? 0 : 1;
}
