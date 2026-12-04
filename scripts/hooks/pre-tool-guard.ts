import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface HookToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

export interface PreToolUsePayload {
  toolCall?: HookToolCall;
  cwd?: string;
  workspacePaths?: string[];
  hookEventName?: string;
  [key: string]: unknown;
}

export interface PreToolUseOptions {
  getCurrentBranch?: (cwd?: string) => string | null;
}

export type PreToolUseResult =
  | {decision: 'allow'}
  | {decision: 'deny'; reason: string};

const FILE_TOOLS = new Set(['read_file', 'edit_file', 'write_file']);
const FILE_PATH_ARG_KEYS = ['Path', 'filePath', 'path'] as const;
const COMMAND_ARG_KEYS = ['CommandLine', 'command'] as const;

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
  '--config-env',
]);

interface CommandToken {
  value: string;
  quoted: boolean;
}

/** Return the active Git branch name in `cwd`, or `null` if unavailable. */
export function getCurrentBranch(cwd?: string): string | null {
  const result = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: cwd || undefined,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) return null;
  const branch = result.stdout.trim();
  return branch || null;
}

function getFirstStringArg(
  args: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | null {
  if (!args) return null;
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val;
    }
  }
  return null;
}

function normalizePath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
}

/**
 * Check whether a file or directory path points to a protected location:
 * - `.env` and `.env.*` (except `.env.example`)
 * - `.durable-mvp/deepseek`
 * - `experiments/`
 */
export function findForbiddenPathReason(rawPath: string): string | null {
  const norm = normalizePath(rawPath);
  if (!norm) return null;

  for (const segment of norm.split('/')) {
    const lower = segment.toLowerCase();
    if (lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example')) {
      return `Blocked by safety-gate: "${rawPath}" references a protected .env file (only .env.example is allowed).`;
    }
  }

  if (/(^|\/)\.durable-mvp\/deepseek(\/|$)/i.test(norm)) {
    return `Blocked by safety-gate: "${rawPath}" touches .durable-mvp/deepseek/, which is reserved for user real-model data.`;
  }

  if (/(^|\/)experiments(\/|$)/i.test(norm)) {
    return `Blocked by safety-gate: "${rawPath}" touches experiments/, which may contain untracked local data.`;
  }

  return null;
}

function splitCommandSegments(command: string): CommandToken[][] {
  const segments: CommandToken[][] = [];
  let currentSegment: CommandToken[] = [];
  let tokenBuf = '';
  let hasToken = false;
  let tokenQuoted = false;
  let quoteChar: '"' | "'" | null = null;

  const pushToken = () => {
    if (!hasToken) return;
    currentSegment.push({value: tokenBuf, quoted: tokenQuoted});
    tokenBuf = '';
    hasToken = false;
    tokenQuoted = false;
  };

  const pushSegment = () => {
    pushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1] ?? '';

    if (quoteChar !== null) {
      if (quoteChar === '"' && ch === '\\' && (next === '"' || next === '\\')) {
        tokenBuf += next;
        i++;
        continue;
      }
      if (ch === quoteChar) {
        quoteChar = null;
        continue;
      }
      tokenBuf += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      hasToken = true;
      tokenQuoted = true;
      continue;
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      pushSegment();
      i++;
      continue;
    }

    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
      pushSegment();
      continue;
    }

    if (ch === '>' && next === '>') {
      pushToken();
      i++;
      continue;
    }

    if (ch === '<' || ch === '>') {
      pushToken();
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      pushToken();
      continue;
    }

    hasToken = true;
    tokenBuf += ch;
  }

  pushSegment();
  return segments;
}

function checkTokenForForbiddenPath(tokenValue: string): string | null {
  const direct = findForbiddenPathReason(tokenValue);
  if (direct) return direct;

  const eqIdx = tokenValue.indexOf('=');
  if (eqIdx > 0 && eqIdx < tokenValue.length - 1) {
    const rhs = tokenValue.slice(eqIdx + 1);
    const rhsReason = findForbiddenPathReason(rhs);
    if (rhsReason) return rhsReason;
  }

  return null;
}

function isShellWrapper(cmdName: string): boolean {
  return (
    cmdName === 'cmd' ||
    cmdName === 'cmd.exe' ||
    cmdName === 'sh' ||
    cmdName === 'bash' ||
    cmdName === 'pwsh' ||
    cmdName === 'pwsh.exe' ||
    cmdName === 'powershell' ||
    cmdName === 'powershell.exe'
  );
}

function isInlineCodeFlag(cmdName: string, flag: string): boolean {
  const lower = flag.toLowerCase();
  if (cmdName === 'node' || cmdName === 'node.exe') {
    return lower === '-e' || lower === '--eval' || lower === '-p' || lower === '--print';
  }
  if (cmdName.startsWith('python')) {
    return lower === '-c';
  }
  return false;
}

function evaluateCommandText(
  command: string,
  workspaceCwd: string | undefined,
  resolveBranch: (cwd?: string) => string | null,
  depth = 0,
): PreToolUseResult {
  if (depth > 3) return {decision: 'allow'};

  const segments = splitCommandSegments(command);
  for (const segment of segments) {
    let idx = 0;
    while (idx < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[idx].value)) {
      const envReason = checkTokenForForbiddenPath(segment[idx].value);
      if (envReason) return {decision: 'deny', reason: envReason};
      idx++;
    }
    if (idx >= segment.length) continue;

    const cmdBase = path.posix.basename(normalizePath(segment[idx].value)).toLowerCase();

    // Recursively inspect shell wrapper payloads (e.g., cmd /c "...", pwsh -Command "...").
    if (isShellWrapper(cmdBase)) {
      for (let i = idx + 1; i < segment.length - 1; i++) {
        const flag = segment[i].value.toLowerCase();
        if (flag === '/c' || flag === '/k' || flag === '-c' || flag === '-command') {
          const nested = evaluateCommandText(
            segment[i + 1].value,
            workspaceCwd,
            resolveBranch,
            depth + 1,
          );
          if (nested.decision === 'deny') return nested;
        }
      }
    }

    // Inspect git subcommands and dangerous flags.
    let gitSubcommand: string | null = null;
    let gitSubcommandIdx = -1;
    let gitWorkingDir = workspaceCwd;

    if (cmdBase === 'git' || cmdBase === 'git.exe') {
      let i = idx + 1;
      while (i < segment.length) {
        const tok = segment[i].value;
        if (tok === '--') break;
        if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
          if (tok === '-C' && i + 1 < segment.length) {
            const dirArg = segment[i + 1].value;
            gitWorkingDir = gitWorkingDir ? path.resolve(gitWorkingDir, dirArg) : dirArg;
          }
          i += 2;
          continue;
        }
        if (tok.startsWith('-')) {
          if (tok.startsWith('-C') && tok.length > 2) {
            const dirArg = tok.slice(2);
            gitWorkingDir = gitWorkingDir ? path.resolve(gitWorkingDir, dirArg) : dirArg;
          }
          i++;
          continue;
        }
        gitSubcommand = tok.toLowerCase();
        gitSubcommandIdx = i;
        break;
      }

      if (gitSubcommand === 'push') {
        for (let i = gitSubcommandIdx + 1; i < segment.length; i++) {
          const tok = segment[i].value;
          if (tok === '--') break;
          if (
            tok === '--force' ||
            tok.startsWith('--force=') ||
            tok === '--force-with-lease' ||
            tok.startsWith('--force-with-lease=') ||
            /^-[a-zA-Z]*f[a-zA-Z]*$/.test(tok)
          ) {
            return {
              decision: 'deny',
              reason: `Blocked by safety-gate: dangerous git push flag "${tok}" is not allowed.`,
            };
          }
        }
      } else if (gitSubcommand === 'reset') {
        for (let i = gitSubcommandIdx + 1; i < segment.length; i++) {
          const tok = segment[i].value;
          if (tok === '--') break;
          if (tok === '--hard') {
            return {
              decision: 'deny',
              reason: 'Blocked by safety-gate: "git reset --hard" is not allowed.',
            };
          }
        }
      } else if (gitSubcommand === 'commit') {
        const branch = resolveBranch(gitWorkingDir);
        if (branch === 'main') {
          return {
            decision: 'deny',
            reason:
              'Blocked by safety-gate: direct "git commit" on branch "main" is not allowed. Create a feature branch first.',
          };
        }
      }
    }

    // Check remaining tokens for forbidden path references.
    for (let i = idx + 1; i < segment.length; i++) {
      const tok = segment[i];

      // Avoid false positives on commit message text in `git commit -m "..."`.
      if (gitSubcommand === 'commit' && i > gitSubcommandIdx) {
        const prev = segment[i - 1]?.value;
        if (prev === '-m' || prev === '--message') continue;
        if (tok.value.startsWith('--message=') || tok.value.startsWith('-m=')) continue;
      }

      const pathReason = checkTokenForForbiddenPath(tok.value);
      if (pathReason) return {decision: 'deny', reason: pathReason};

      // Check inline script strings (`node -e "..."` / `python -c "..."`) for forbidden path literals.
      if (isInlineCodeFlag(cmdBase, segment[i - 1]?.value ?? '')) {
        for (const fragment of tok.value.split(/[\s'"(),;]+/)) {
          if (!fragment) continue;
          const inlineReason = findForbiddenPathReason(fragment);
          if (inlineReason) return {decision: 'deny', reason: inlineReason};
        }
      }
    }
  }

  return {decision: 'allow'};
}

/** Evaluate a PreToolUse hook payload and return an allow/deny decision. */
export function evaluatePreToolUse(
  payload: PreToolUsePayload,
  opts: PreToolUseOptions = {},
): PreToolUseResult {
  const toolName = String(payload?.toolCall?.name ?? '').toLowerCase();
  const args = payload?.toolCall?.args;
  const resolveBranch = opts.getCurrentBranch ?? getCurrentBranch;
  const workspaceCwd = payload?.cwd || payload?.workspacePaths?.[0];

  if (FILE_TOOLS.has(toolName)) {
    const filePath = getFirstStringArg(args, FILE_PATH_ARG_KEYS);
    if (filePath) {
      const reason = findForbiddenPathReason(filePath);
      if (reason) return {decision: 'deny', reason};
    }
    return {decision: 'allow'};
  }

  if (toolName === 'run_command') {
    const command = getFirstStringArg(args, COMMAND_ARG_KEYS);
    if (command) {
      return evaluateCommandText(command, workspaceCwd, resolveBranch);
    }
    return {decision: 'allow'};
  }

  return {decision: 'allow'};
}

function runCli(): number {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch (err) {
    console.error('[pre-tool-guard] failed reading stdin, failing safe:', err);
    process.stdout.write(JSON.stringify({decision: 'allow'}) + '\n');
    return 0;
  }

  if (!raw.trim()) {
    console.error('[pre-tool-guard] empty stdin, failing safe.');
    process.stdout.write(JSON.stringify({decision: 'allow'}) + '\n');
    return 0;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error('[pre-tool-guard] invalid JSON on stdin, failing safe:', err);
    process.stdout.write(JSON.stringify({decision: 'allow'}) + '\n');
    return 0;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.error('[pre-tool-guard] non-object payload on stdin, failing safe.');
    process.stdout.write(JSON.stringify({decision: 'allow'}) + '\n');
    return 0;
  }

  const result = evaluatePreToolUse(parsed as PreToolUsePayload);
  process.stdout.write(JSON.stringify(result) + '\n');
  return 0;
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
  process.exitCode = runCli();
}
