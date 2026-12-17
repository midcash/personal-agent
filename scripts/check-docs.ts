import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
export const REQUIRED_RUNTIME_FILES = [
  'src/runtime/host.ts',
  'src/runtime/server.ts',
  'src/adapters/sqlite-store.ts',
  'src/adapters/telemetry.ts',
  'src/core/ports.ts',
  'src/core/schemas.ts',
] as const;
export const REFERENCE_PREFIXES = ['docs/', 'src/', 'scripts/', 'tests/'] as const;

const excluded = new Set([
  '.git', '.venv', 'node_modules', 'build', 'dist', 'experiments', 'artifacts', '.tmp',
  '.chronomind', '.durable-mvp',
]);

function* documents(root: string, dir = ''): Generator<string> {
  for (const entry of fs.readdirSync(path.join(root, dir), {withFileTypes: true})) {
    const file = path.posix.join(dir, entry.name);
    if (entry.isFile() && /\.md$/i.test(file)) yield file;
    if (entry.isDirectory() && (dir || file === 'docs' || file === '.github') && !excluded.has(entry.name.toLowerCase())) {
      yield* documents(root, file);
    }
  }
}

function addHeading(anchors: Set<string>, heading: string) {
  // GitHub keeps each space as a dash, even around punctuation that is removed.
  const slug = heading.replace(/\s+#+\s*$/, '').trim().toLowerCase()
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-');
  let id = slug;
  for (let i = 1; anchors.has(id); i++) id = `${slug}-${i}`;
  anchors.add(id);
}

function parseDocument(file: string, text: string) {
  const anchors = new Set<string>();
  const links: {line: number; url: string}[] = [];
  const inlinePaths: typeof links = [];
  let fence = '';
  for (const [index, raw] of text.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && raw.trim() === marker) fence = '';
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }

    const heading = /^ {0,3}#{1,6}\s+(.+)$/.exec(raw);
    if (heading) addHeading(anchors, heading[1]);

    const line = index + 1;
    const prose = raw.replace(/(`+)(.+?)\1/g, (_, _ticks, code: string) => {
      // Preserve README's inline repository paths, but ignore example Markdown.
      if (file === 'README.md' && !code.includes('\\') && REFERENCE_PREFIXES.some(p => code.startsWith(p))) {
        inlinePaths.push({line, url: code});
      }
      return '';
    });
    // Inline links, images and reference definitions. Accept <paths with spaces>.
    for (const match of prose.matchAll(/(?:\]\(\s*|^ {0,3}\[[^\]]+\]:\s*)(?:<([^>]+)>|((?:[^\s()<>]|\([^()]*\))+))/g)) {
      links.push({line, url: match[1] ?? match[2]});
    }
  }
  return {anchors, links: links.concat(inlinePaths)};
}

export function findProblems(root = ROOT, withLocations = false): string[] {
  const problems: string[] = [];
  for (const rel of REQUIRED_RUNTIME_FILES) {
    if (!fs.statSync(path.join(root, rel), {throwIfNoEntry: false})?.isFile()) {
      problems.push(`required runtime file missing: ${rel}`);
    }
  }

  // Index every heading before resolving cross-document links.
  const docs = new Map<string, ReturnType<typeof parseDocument>>();
  for (const file of documents(root)) {
    docs.set(file, parseDocument(file, fs.readFileSync(path.join(root, file), 'utf8')));
  }
  if (!docs.has('README.md')) problems.push('README.md missing');

  for (const [file, {links}] of docs) {
    for (const {line, url} of links) {
      if (/^(?:[a-z][\w+.-]*:|\/)/i.test(url)) continue;
      const source = !withLocations && file === 'README.md' ? 'README' : `${file}:${line}`;
      const [location, fragment = ''] = url.split('#', 2);
      let relative: string;
      let anchor: string;
      try {
        relative = decodeURIComponent(location.split('?')[0]);
        anchor = decodeURIComponent(fragment);
      } catch {
        problems.push(`${source} invalid URL encoding: ${url}`);
        continue;
      }
      const target = relative ? path.posix.join(path.posix.dirname(file), relative) : file;
      if (/^(?:\.\.(?:\/|$)|\/)/.test(target) || /[\\:\0]/.test(target) ||
          target.split('/').some(part => excluded.has(part.toLowerCase()))) {
        problems.push(`${source} path outside check scope: ${url}`);
      } else if (!fs.existsSync(path.join(root, target))) {
        problems.push(`${source} references missing path: ${target}`);
      } else if (anchor && /\.md$/i.test(target) && !docs.get(target)?.anchors.has(anchor)) {
        problems.push(`${source} references missing anchor: ${target}#${anchor}`);
      }
    }
  }
  return [...new Set(problems)];
}

export function checkDocs(root = ROOT): number {
  const problems = findProblems(root, true);
  for (const problem of problems) console.error('[docs-check] FAIL:', problem);
  return problems.length;
}

if (import.meta.main) process.exitCode = checkDocs() ? 1 : 0;
