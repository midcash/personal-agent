import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {renderSchemaDoc, SCHEMA_DOC_REL} from './generate-schema-doc.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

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

const REPO_PATH_PREFIXES = [
  'docs/',
  'durable_mvp/',
  'scripts/',
  'tests/',
  'verification/',
  'desktop/',
  '.agents/',
  '.github/',
  'travel_agent/',
] as const;

const LIVE_DOC_ROOT_FILES = [
  'README.md',
  'AGENTS.md',
  'ARCHITECTURE.md',
  'CONTEXT.md',
  'REVIEW.md',
  'verification/durable-mvp/README.md',
  'desktop/README.md',
] as const;

const VALID_RULE_TRIGGERS = new Set(['always_on', 'model_decision', 'glob', 'manual']);
const DATABASE_SYNC_ALLOWED_FILES = new Set(['personal-store.ts', 'server.ts']);

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function isFile(target: string): boolean {
  return fs.existsSync(target) && fs.statSync(target).isFile();
}

function isDir(target: string): boolean {
  return fs.existsSync(target) && fs.statSync(target).isDirectory();
}

function readUtf8(target: string): string {
  return fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '');
}

function walkFiles(dir: string, predicate: (relPosix: string, fullPath: string) => boolean, baseDir = dir): string[] {
  if (!isDir(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, predicate, baseDir));
    } else if (entry.isFile()) {
      const rel = toPosix(path.relative(baseDir, full));
      if (predicate(rel, full)) results.push(full);
    }
  }
  return results.sort();
}

function stripFencedCodeBlocks(text: string): string {
  const lines = text.split(/\r?\n/);
  const output: string[] = [];
  let fence: {char: string; len: number} | null = null;

  for (const line of lines) {
    if (!fence) {
      const open = line.match(/^\s*(`{3,}|~{3,})/);
      if (open) {
        fence = {char: open[1][0], len: open[1].length};
        output.push('');
        continue;
      }
      output.push(line);
      continue;
    }

    const closeRe = new RegExp(`^\\s*${fence.char}{${fence.len},}\\s*$`);
    if (closeRe.test(line)) {
      fence = null;
    }
    output.push('');
  }
  return output.join('\n');
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = toPosix(path.relative(path.resolve(root), path.resolve(candidate)));
  return rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);
}

function isTravelAgentPath(root: string, candidate: string): boolean {
  const rel = toPosix(path.relative(path.resolve(root), path.resolve(candidate)));
  return rel === 'travel_agent' || rel.startsWith('travel_agent/');
}

function collectLiveDocs(root: string): {rel: string; checkBackticks: boolean}[] {
  const seen = new Set<string>();
  const docs: {rel: string; checkBackticks: boolean}[] = [];

  const add = (rel: string, checkBackticks: boolean) => {
    const norm = toPosix(rel);
    if (seen.has(norm)) return;
    if (!isFile(path.join(root, norm))) return;
    seen.add(norm);
    docs.push({rel: norm, checkBackticks});
  };

  for (const rel of LIVE_DOC_ROOT_FILES) {
    add(rel, true);
  }

  const docsDir = path.join(root, 'docs');
  if (isDir(docsDir)) {
    for (const entry of fs.readdirSync(docsDir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        add(`docs/${entry.name}`, true);
      }
    }
  }

  const adrDir = path.join(root, 'docs/adr');
  if (isDir(adrDir)) {
    for (const entry of fs.readdirSync(adrDir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        add(`docs/adr/${entry.name}`, false);
      }
    }
  }

  const rulesDir = path.join(root, '.agents/rules');
  if (isDir(rulesDir)) {
    for (const entry of fs.readdirSync(rulesDir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        add(`.agents/rules/${entry.name}`, true);
      }
    }
  }

  const skillsDir = path.join(root, '.agents/skills');
  for (const full of walkFiles(
    skillsDir,
    rel => path.posix.basename(rel) === 'SKILL.md' || /(^|\/)references\/[^/]+\.md$/.test(rel),
  )) {
    add(path.relative(root, full), true);
  }

  return docs;
}

function checkLiveDocDeadLinks(root: string, problems: string[]): void {
  const docs = collectLiveDocs(root);

  for (const {rel, checkBackticks} of docs) {
    const fullPath = path.join(root, rel);
    const docDir = path.dirname(fullPath);
    const withoutFences = stripFencedCodeBlocks(readUtf8(fullPath));

    // Mask inline code spans when scanning markdown links so `[label](path)` syntax examples are ignored,
    // while [`label`](real-path) links remain intact.
    const withoutInlineCode = withoutFences.replace(/`[^`\n]+`/g, 'CODE');
    const seenLinks = new Set<string>();
    for (const match of withoutInlineCode.matchAll(/\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g)) {
      let rawTarget = match[1].trim();
      if (rawTarget.startsWith('<') && rawTarget.endsWith('>')) {
        rawTarget = rawTarget.slice(1, -1).trim();
      }
      if (!rawTarget) continue;
      if (/^(?:https?:\/\/|mailto:|#)/i.test(rawTarget)) continue;
      if (/^[A-Za-z]:/.test(rawTarget) || rawTarget.includes('\\')) continue;

      const clean = rawTarget.split(/[#?]/, 1)[0].trim();
      if (!clean || /[*<>{}]/.test(clean)) continue;
      if (seenLinks.has(clean)) continue;
      seenLinks.add(clean);

      const cleanNoDot = clean.replace(/^\.\//, '');
      if (cleanNoDot === 'travel_agent' || cleanNoDot.startsWith('travel_agent/') || cleanNoDot.includes('/travel_agent/')) {
        problems.push(
          `${rel}: dead link to retired travel_agent path "${rawTarget}". Fix: remove or update the reference to an active file.`,
        );
        continue;
      }

      const relCandidate = path.resolve(docDir, clean);
      if (isTravelAgentPath(root, relCandidate)) {
        problems.push(
          `${rel}: dead link to retired travel_agent path "${rawTarget}". Fix: remove or update the reference to an active file.`,
        );
        continue;
      }

      const hasRepoPrefix = REPO_PATH_PREFIXES.some(prefix => clean.startsWith(prefix));
      const rootCandidate = path.resolve(root, clean);

      const existsRel = isInsideRoot(root, relCandidate) && fs.existsSync(relCandidate);
      const existsRoot = hasRepoPrefix && isInsideRoot(root, rootCandidate) && fs.existsSync(rootCandidate);

      if (!existsRel && !existsRoot) {
        problems.push(
          `${rel}: dead markdown link "${rawTarget}". Fix: update the link target to an existing file or remove it.`,
        );
      }
    }

    if (!checkBackticks) continue;

    const seenTokens = new Set<string>();
    for (const match of withoutFences.matchAll(/`([^`\n]+)`/g)) {
      const rawToken = match[1].trim();
      if (!rawToken) continue;
      if (/^(?:https?:\/\/|mailto:)/i.test(rawToken)) continue;
      if (/^[A-Za-z]:/.test(rawToken) || rawToken.includes('\\')) continue;
      if (/[*<>{}]/.test(rawToken)) continue;
      if (!REPO_PATH_PREFIXES.some(prefix => rawToken.startsWith(prefix))) continue;

      let clean = rawToken.split(/[#?]/, 1)[0].trim();
      if (clean.endsWith('/')) clean = clean.slice(0, -1);
      if (!clean || seenTokens.has(clean)) continue;
      seenTokens.add(clean);

      if (clean === 'travel_agent' || clean.startsWith('travel_agent/')) {
        problems.push(
          `${rel}: dead inline path to retired "${rawToken}". Fix: remove or replace the retired travel_agent/ reference.`,
        );
        continue;
      }

      // Build artifacts under durable_mvp/dist are gitignored and absent before `npm run build`.
      if (clean === 'durable_mvp/dist' || clean.startsWith('durable_mvp/dist/')) {
        continue;
      }

      const resolved = path.resolve(root, clean);
      if (!isInsideRoot(root, resolved) || !fs.existsSync(resolved)) {
        problems.push(
          `${rel}: dead inline path reference "${rawToken}". Fix: update or remove the missing repository path.`,
        );
      }
    }
  }
}

function checkAgentsMdSize(root: string, problems: string[]): void {
  const agentsPath = path.join(root, 'AGENTS.md');
  if (!isFile(agentsPath)) {
    problems.push(
      'AGENTS.md is missing. Fix: move module-specific guidance into .agents/rules/ or docs/ to keep AGENTS.md <= 120 lines.',
    );
    return;
  }

  const text = readUtf8(agentsPath);
  const lineCount = text === '' ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length;
  if (lineCount > 120) {
    problems.push(
      `AGENTS.md has ${lineCount} lines (max 120). Fix: move module-specific guidance into .agents/rules/ or docs/ to keep AGENTS.md <= 120 lines.`,
    );
  }
}

function parseFrontmatter(
  text: string,
): {ok: true; fields: Record<string, string>; listKeys: Set<string>} | {ok: false; error: string} {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return {ok: false, error: 'missing leading YAML frontmatter block (---)'};
  }
  const rest = normalized.slice(4);
  const endMatch = rest.match(/\n---(?:\n|$)/);
  if (!endMatch || endMatch.index === undefined) {
    return {ok: false, error: 'unterminated YAML frontmatter block'};
  }

  const block = rest.slice(0, endMatch.index);
  const fields: Record<string, string> = {};
  const listKeys = new Set<string>();
  let currentListKey: string | null = null;

  for (const rawLine of block.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (currentListKey && /^\s*-\s+/.test(rawLine)) {
      listKeys.add(currentListKey);
      const item = rawLine.replace(/^\s*-\s+/, '').trim().replace(/^["']|["']$/g, '');
      if (item) {
        fields[currentListKey] = fields[currentListKey] ? `${fields[currentListKey]}, ${item}` : item;
      }
      continue;
    }

    const kv = rawLine.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) {
      currentListKey = null;
      continue;
    }
    const key = kv[1];
    let val = kv[2].trim();
    if (!val) {
      currentListKey = key;
      fields[key] = '';
      continue;
    }
    currentListKey = null;
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }
    fields[key] = val;
  }

  return {ok: true, fields, listKeys};
}

function collectHookCommands(node: unknown, out: string[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectHookCommands(item, out);
    return;
  }
  const record = node as Record<string, unknown>;
  if (typeof record.command === 'string') {
    out.push(record.command);
  }
  for (const val of Object.values(record)) {
    collectHookCommands(val, out);
  }
}

function splitCommandTokens(command: string): string[] {
  const tokens: string[] = [];
  for (const m of command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  return tokens.filter(Boolean);
}

function checkAgentsConfig(root: string, problems: string[]): void {
  // 1. .agents/rules/*.md
  const rulesDir = path.join(root, '.agents/rules');
  if (isDir(rulesDir)) {
    const ruleFiles = fs
      .readdirSync(rulesDir, {withFileTypes: true})
      .filter(e => e.isFile() && e.name.endsWith('.md'))
      .map(e => e.name)
      .sort();

    for (const name of ruleFiles) {
      const rel = `.agents/rules/${name}`;
      const parsed = parseFrontmatter(readUtf8(path.join(rulesDir, name)));
      if (!parsed.ok) {
        problems.push(
          `${rel}: ${parsed.error}. Fix: add YAML frontmatter with snake_case trigger (always_on, model_decision, glob, or manual).`,
        );
        continue;
      }

      const {fields} = parsed;
      const camelKey = Object.keys(fields).find(k => /[A-Z]/.test(k));
      if (camelKey) {
        problems.push(
          `${rel}: frontmatter key "${camelKey}" uses camelCase. Fix: use snake_case frontmatter keys (trigger, globs, description).`,
        );
      }

      const trigger = fields.trigger;
      if (!trigger || !VALID_RULE_TRIGGERS.has(trigger)) {
        problems.push(
          `${rel}: invalid or missing frontmatter trigger "${trigger ?? ''}". Fix: set trigger to always_on, model_decision, glob, or manual (snake_case).`,
        );
        continue;
      }

      if ('glob' in fields) {
        problems.push(
          `${rel}: frontmatter key "glob" is not supported. Fix: use "globs" (plural), not "glob", in YAML frontmatter.`,
        );
      }

      if (trigger === 'glob') {
        if (parsed.listKeys.has('globs')) {
          problems.push(
            `${rel}: frontmatter "globs" uses a YAML list. Fix: write globs as a single comma-separated string, e.g. globs: "**/durable_mvp/*.ts".`,
          );
        }
        const globsRaw = (fields.globs || '').trim();
        if (!globsRaw) {
          if (!('glob' in fields)) {
            problems.push(
              `${rel}: rule with trigger "glob" is missing globs. Fix: add non-empty globs in YAML frontmatter.`,
            );
          }
        } else {
          for (const rawSeg of globsRaw.split(',')) {
            const seg = rawSeg.trim();
            if (!seg) {
              problems.push(
                `${rel}: frontmatter globs contains an empty segment ("${globsRaw}"). Fix: remove trailing or duplicate commas in globs.`,
              );
              continue;
            }
            if (seg.includes('\\')) {
              problems.push(
                `${rel}: frontmatter glob "${seg}" contains a backslash. Fix: use forward slashes "/" in globs, e.g. "**/durable_mvp/*.ts".`,
              );
            }
            if (/[{}]/.test(seg)) {
              problems.push(
                `${rel}: frontmatter glob "${seg}" uses brace expansion. Fix: expand brace patterns into comma-separated globs, e.g. "**/*.ts, **/*.tsx".`,
              );
            }
            if (seg.includes('/') && !seg.startsWith('**/') && !seg.startsWith('/') && !/^[A-Za-z]:/.test(seg)) {
              problems.push(
                `${rel}: frontmatter glob "${seg}" is missing "**/". Fix: Antigravity matches globs against absolute paths; prefix workspace-relative paths with "**/", e.g. "**/durable_mvp/*.ts".`,
              );
            }
          }
        }
      }

      if (trigger === 'model_decision') {
        const desc = (fields.description || '').trim();
        if (!desc) {
          problems.push(
            `${rel}: rule with trigger "model_decision" is missing description. Fix: add non-empty description in YAML frontmatter.`,
          );
        }
      }
    }
  }

  // 2. .agents/skills/*/SKILL.md
  const skillsDir = path.join(root, '.agents/skills');
  for (const full of walkFiles(skillsDir, rel => path.posix.basename(rel) === 'SKILL.md')) {
    const rel = toPosix(path.relative(root, full));
    const parsed = parseFrontmatter(readUtf8(full));
    if (!parsed.ok) {
      problems.push(
        `${rel}: ${parsed.error}. Fix: add YAML frontmatter with lowercase-hyphenated name and non-empty description.`,
      );
      continue;
    }

    const {fields} = parsed;
    const skillName = (fields.name || '').trim();
    if (!skillName || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skillName)) {
      problems.push(
        `${rel}: invalid or missing skill name "${skillName}". Fix: set a non-empty lowercase-hyphenated name in SKILL.md frontmatter.`,
      );
    }

    const desc = (fields.description || '').trim();
    if (!desc) {
      problems.push(
        `${rel}: missing skill description. Fix: add a non-empty description in SKILL.md frontmatter.`,
      );
    }
  }

  // 3. .agents/hooks.json
  const hooksPath = path.join(root, '.agents/hooks.json');
  if (!isFile(hooksPath)) {
    problems.push(
      '.agents/hooks.json is missing. Fix: create .agents/hooks.json with valid hook handlers.',
    );
    return;
  }

  let hooksJson: unknown;
  try {
    hooksJson = JSON.parse(readUtf8(hooksPath));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    problems.push(
      `.agents/hooks.json failed JSON parse (${message}). Fix: restore valid JSON in .agents/hooks.json.`,
    );
    return;
  }

  if (!hooksJson || typeof hooksJson !== 'object' || Array.isArray(hooksJson)) {
    problems.push(
      '.agents/hooks.json must parse to a JSON object. Fix: ensure top-level .agents/hooks.json is a JSON object.',
    );
    return;
  }

  const commands: string[] = [];
  collectHookCommands(hooksJson, commands);
  const agentsDir = path.join(root, '.agents');

  for (const cmd of commands) {
    for (const rawToken of splitCommandTokens(cmd)) {
      const token = toPosix(rawToken);
      if (token.startsWith('-')) continue;
      const isLocalPath =
        token.startsWith('./') ||
        token.startsWith('../') ||
        (token.includes('/') && /\.(?:[cm]?[jt]s|sh|ps1|py)$/i.test(token));
      if (!isLocalPath) continue;

      const resolved = path.resolve(agentsDir, token);
      if (!isFile(resolved)) {
        const relResolved = toPosix(path.relative(root, resolved));
        problems.push(
          `.agents/hooks.json command "${cmd}" references missing script "${rawToken}" (resolved "${relResolved}"). Fix: create the script or fix the path relative to .agents/.`,
        );
      }
    }
  }
}

function extractStaticModuleSpecifiers(filePath: string, sourceText: string): string[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return specifiers;
}

function checkLayeredImports(root: string, problems: string[]): void {
  const serverDir = path.join(root, 'durable_mvp');
  if (isDir(serverDir)) {
    const serverFiles = fs
      .readdirSync(serverDir, {withFileTypes: true})
      .filter(e => e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.d.ts'))
      .map(e => e.name)
      .sort();

    for (const file of serverFiles) {
      const sourceLayer = DURABLE_MVP_LAYERS[file];
      if (sourceLayer === undefined) {
        problems.push(
          `durable_mvp/${file} has no assigned layer. Fix: assign its layer in ARCHITECTURE.md and scripts/harness-check.ts.`,
        );
        continue;
      }

      const fullPath = path.join(serverDir, file);
      const specifiers = extractStaticModuleSpecifiers(fullPath, readUtf8(fullPath));
      for (const spec of specifiers) {
        if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
        const resolved = path.resolve(serverDir, spec);
        const relFromServer = toPosix(path.relative(serverDir, resolved));

        if (relFromServer === 'web' || relFromServer.startsWith('web/')) {
          problems.push(
            `durable_mvp/${file} (L${sourceLayer}) imports frontend file "${spec}". Fix: keep server modules decoupled from durable_mvp/web/.`,
          );
          continue;
        }

        if (relFromServer === '..' || relFromServer.startsWith('../')) continue;
        const targetName = relFromServer.replace(/\.(?:[cm]?js)$/, '.ts');
        const targetLayer = DURABLE_MVP_LAYERS[targetName];
        if (targetLayer !== undefined && targetLayer > sourceLayer) {
          problems.push(
            `durable_mvp/${file} (L${sourceLayer}) imports higher-layer durable_mvp/${targetName} (L${targetLayer}). Fix: move shared logic to L${sourceLayer} or lower.`,
          );
        }
      }
    }
  }

  const webDir = path.join(root, 'durable_mvp/web');
  for (const fullPath of walkFiles(webDir, rel => rel.endsWith('.ts') && !rel.endsWith('.d.ts'))) {
    const relWeb = toPosix(path.relative(webDir, fullPath));
    const specifiers = extractStaticModuleSpecifiers(fullPath, readUtf8(fullPath));

    for (const spec of specifiers) {
      if (spec.startsWith('node:')) {
        problems.push(
          `durable_mvp/web/${relWeb} imports Node module "${spec}". Fix: remove node:* imports from browser code in durable_mvp/web/.`,
        );
        continue;
      }

      if (spec.startsWith('./') || spec.startsWith('../')) {
        const resolved = path.resolve(path.dirname(fullPath), spec);
        const relFromWeb = toPosix(path.relative(webDir, resolved));
        if (relFromWeb === '..' || relFromWeb.startsWith('../') || path.isAbsolute(relFromWeb)) {
          problems.push(
            `durable_mvp/web/${relWeb} imports outside durable_mvp/web/ ("${spec}"). Fix: restrict frontend imports to modules inside durable_mvp/web/.`,
          );
        }
      }
    }
  }
}

function checkSchemaDocFreshness(root: string, problems: string[]): void {
  let expected: string;
  try {
    expected = renderSchemaDoc(root);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    problems.push(
      `Cannot render schema doc (${message}). Fix: restore SCHEMA_SQL and window constants in durable_mvp/personal-store.ts and run npm run docs:generate.`,
    );
    return;
  }

  const schemaDocPath = path.join(root, SCHEMA_DOC_REL);
  if (!isFile(schemaDocPath)) {
    problems.push(`${SCHEMA_DOC_REL} is missing. Fix: run npm run docs:generate.`);
    return;
  }

  const actual = readUtf8(schemaDocPath).replace(/\r\n/g, '\n');
  if (actual !== expected) {
    problems.push(`${SCHEMA_DOC_REL} is out of date. Fix: run npm run docs:generate.`);
  }
}

function checkDesktopEntryFiles(root: string, problems: string[]): void {
  for (const rel of DESKTOP_ENTRY_FILES) {
    if (!isFile(path.join(root, rel))) {
      problems.push(`missing desktop entrypoint ${rel}. Fix: restore missing desktop entrypoint ${rel}.`);
    }
  }
}

function checkFrontendZeroExternalUrls(root: string, problems: string[]): void {
  const durableDir = path.join(root, 'durable_mvp');
  if (!isDir(durableDir)) return;

  const targets: string[] = [];
  for (const entry of fs.readdirSync(durableDir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isFile() && (entry.name.endsWith('.html') || entry.name.endsWith('.css'))) {
      targets.push(path.join(durableDir, entry.name));
    }
  }
  targets.push(
    ...walkFiles(path.join(durableDir, 'web'), rel => rel.endsWith('.ts') && !rel.endsWith('.d.ts')),
  );

  for (const fullPath of targets) {
    const text = readUtf8(fullPath);
    const match = text.match(/https?:\/\/\S*/i);
    if (match) {
      const rel = toPosix(path.relative(root, fullPath));
      problems.push(
        `${rel} contains external URL "${match[0]}". Fix: bundle or vendor assets locally instead of referencing external URLs.`,
      );
    }
  }
}

function checkRestrictedDatabaseSync(root: string, problems: string[]): void {
  const durableDir = path.join(root, 'durable_mvp');
  if (!isDir(durableDir)) return;

  const serverFiles = fs
    .readdirSync(durableDir, {withFileTypes: true})
    .filter(e => e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.d.ts'))
    .map(e => e.name)
    .sort();

  for (const file of serverFiles) {
    if (DATABASE_SYNC_ALLOWED_FILES.has(file)) continue;
    const text = readUtf8(path.join(durableDir, file));
    if (/\bnew\s+DatabaseSync\b/.test(text)) {
      problems.push(
        `durable_mvp/${file} uses "new DatabaseSync". Fix: route business SQLite access through durable_mvp/personal-store.ts.`,
      );
    }
  }
}

/** Run all architectural, doc, config, and golden-principle harness checks under root. */
export function findHarnessProblems(root = ROOT): string[] {
  const problems: string[] = [];
  checkLiveDocDeadLinks(root, problems);
  checkAgentsMdSize(root, problems);
  checkAgentsConfig(root, problems);
  checkLayeredImports(root, problems);
  checkSchemaDocFreshness(root, problems);
  checkDesktopEntryFiles(root, problems);
  checkFrontendZeroExternalUrls(root, problems);
  checkRestrictedDatabaseSync(root, problems);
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
  return process.platform === 'win32'
    ? actual.toLowerCase() === current.toLowerCase()
    : actual === current;
}

if (isMainModule()) {
  const failures = checkHarness();
  process.exitCode = failures === 0 ? 0 : 1;
}
