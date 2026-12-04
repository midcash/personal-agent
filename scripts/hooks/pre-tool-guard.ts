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
  | {decision: 'deny'; reason: string}
  | {decision: 'force_ask'; reason: string};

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

const GIT_PUSH_VALUE_FLAGS = new Set([
  '-o',
  '--push-option',
  '--receive-pack',
  '--exec',
  '--repo',
]);

const GIT_CHECKOUT_VALUE_FLAGS = new Set([
  '-b',
  '-B',
  '--orphan',
  '--conflict',
]);

const GIT_RESTORE_VALUE_FLAGS = new Set([
  '-s',
  '--source',
  '--conflict',
]);

const GIT_READ_ONLY_INSPECT_SUBCOMMANDS = new Set([
  'log',
  'show',
  'diff',
  'grep',
  'blame',
]);

const SEARCH_COMMANDS = new Set([
  'rg',
  'rg.exe',
  'grep',
  'grep.exe',
  'egrep',
  'fgrep',
  'findstr',
  'findstr.exe',
  'select-string',
]);

const SEARCH_PATH_FLAGS_EXACT = new Set(['-f']);
const SEARCH_PATH_FLAGS_LOWER = new Set(['-path', '-literalpath', '--file', '--ignore-file']);
const SEARCH_PATTERN_FLAGS_EXACT = new Set(['-e', '-g']);
const SEARCH_PATTERN_FLAGS_LOWER = new Set([
  '--regexp',
  '-pattern',
  '--glob',
  '--iglob',
  '-notmatch',
]);
const SEARCH_OTHER_VALUE_FLAGS_EXACT = new Set(['-A', '-B', '-C', '-m', '-t', '-T', '-M', '-j']);
const SEARCH_OTHER_VALUE_FLAGS_LOWER = new Set([
  '--after-context',
  '--before-context',
  '--context',
  '--max-count',
  '--type',
  '--type-not',
  '--max-columns',
  '--max-depth',
  '--threads',
  '--encoding',
  '--color',
  '--colors',
  '--sort',
  '--sortr',
]);

const HOOK_WRITE_COMMANDS = new Set([
  'rm',
  'del',
  'erase',
  'remove-item',
  'ri',
  'mv',
  'move',
  'move-item',
  'mi',
  'cp',
  'copy',
  'copy-item',
  'cpi',
  'tee',
  'set-content',
  'sc',
  'add-content',
  'ac',
  'out-file',
]);

interface CommandToken {
  value: string;
  quoted: boolean;
  redirectTarget: boolean;
}

interface ForbiddenPathCheckOptions {
  ignoreExperiments?: boolean;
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

function resolveRelativeFromWorkspace(normPath: string, workspaceRoot: string): string {
  const normRoot = normalizePath(workspaceRoot);
  if (normRoot.startsWith('/')) {
    const resolvedRoot = path.posix.resolve(normRoot);
    const resolvedTarget = path.posix.resolve(resolvedRoot, normPath);
    return normalizePath(path.posix.relative(resolvedRoot, resolvedTarget));
  }
  const resolvedRoot = path.win32.resolve(normRoot);
  const resolvedTarget = path.win32.resolve(resolvedRoot, normPath);
  return normalizePath(path.win32.relative(resolvedRoot, resolvedTarget));
}

function isExperimentsTarget(norm: string, workspaceRoot?: string): boolean {
  if (workspaceRoot) {
    const relLower = resolveRelativeFromWorkspace(norm, workspaceRoot).toLowerCase();
    return relLower === 'experiments' || relLower.startsWith('experiments/');
  }

  const collapsed = normalizePath(path.posix.normalize(norm));
  if (/(^|\/)node_modules(\/|$)/i.test(collapsed)) {
    return false;
  }

  return /(^|\/)experiments(\/|$)/i.test(collapsed);
}

/**
 * Check whether a file or directory path points to a protected location:
 * - `.env` and `.env.*` (except `.env.example`)
 * - `.durable-mvp/deepseek`
 * - `experiments/` (scoped to `workspaceRoot` when provided, ignoring `node_modules/`)
 */
export function findForbiddenPathReason(
  rawPath: string,
  workspaceRoot?: string,
  options: ForbiddenPathCheckOptions = {},
): string | null {
  const norm = normalizePath(rawPath);
  if (!norm) return null;

  const collapsed = normalizePath(path.posix.normalize(norm));

  for (const candidate of [norm, collapsed]) {
    for (const segment of candidate.split('/')) {
      const lower = segment.toLowerCase();
      if (lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example')) {
        return `Blocked by safety-gate: "${rawPath}" references a protected .env file (only .env.example is allowed).`;
      }
    }

    if (/(^|\/)\.durable-mvp\/deepseek(\/|$)/i.test(candidate)) {
      return `Blocked by safety-gate: "${rawPath}" touches .durable-mvp/deepseek/, which is reserved for user real-model data.`;
    }
  }

  if (!options.ignoreExperiments && isExperimentsTarget(norm, workspaceRoot)) {
    return `Blocked by safety-gate: "${rawPath}" touches experiments/, which may contain untracked local data.`;
  }

  return null;
}

function isProtectedHookConfigPath(rawPath: string, workspaceRoot?: string): boolean {
  const norm = normalizePath(rawPath);
  if (!norm) return false;

  if (workspaceRoot) {
    const relLower = resolveRelativeFromWorkspace(norm, workspaceRoot).toLowerCase();
    if (
      relLower === '.agents/hooks.json' ||
      relLower === 'scripts/hooks' ||
      relLower.startsWith('scripts/hooks/')
    ) {
      return true;
    }
  }

  const collapsed = normalizePath(path.posix.normalize(norm)).toLowerCase();
  return (
    /(^|\/)\.agents\/hooks\.json$/i.test(collapsed) ||
    /(^|\/)scripts\/hooks(\/|$)/i.test(collapsed)
  );
}

function splitCommandSegments(command: string): CommandToken[][] {
  const segments: CommandToken[][] = [];
  let currentSegment: CommandToken[] = [];
  let tokenBuf = '';
  let hasToken = false;
  let tokenQuoted = false;
  let nextIsRedirectTarget = false;
  let quoteChar: '"' | "'" | null = null;

  const pushToken = () => {
    if (!hasToken) return;
    currentSegment.push({
      value: tokenBuf,
      quoted: tokenQuoted,
      redirectTarget: nextIsRedirectTarget,
    });
    tokenBuf = '';
    hasToken = false;
    tokenQuoted = false;
    nextIsRedirectTarget = false;
  };

  const pushSegment = () => {
    pushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
    nextIsRedirectTarget = false;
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
      nextIsRedirectTarget = true;
      i++;
      continue;
    }

    if (ch === '>') {
      pushToken();
      nextIsRedirectTarget = true;
      continue;
    }

    if (ch === '<') {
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

function checkTokenForForbiddenPath(
  tokenValue: string,
  workspaceRoot?: string,
  options: ForbiddenPathCheckOptions = {},
): string | null {
  const direct = findForbiddenPathReason(tokenValue, workspaceRoot, options);
  if (direct) return direct;

  const eqIdx = tokenValue.indexOf('=');
  if (eqIdx > 0 && eqIdx < tokenValue.length - 1) {
    const rhs = tokenValue.slice(eqIdx + 1);
    const rhsReason = findForbiddenPathReason(rhs, workspaceRoot, options);
    if (rhsReason) return rhsReason;
  }

  return null;
}

function isWholeTreePathspec(tokenValue: string): boolean {
  const trimmed = tokenValue.trim();
  return trimmed === '.' || trimmed === './' || trimmed === '.\\' || trimmed === ':/';
}

function isDangerousPushFlag(tok: string): boolean {
  return (
    tok === '--force' ||
    tok.startsWith('--force=') ||
    tok === '--force-with-lease' ||
    tok.startsWith('--force-with-lease=') ||
    tok === '--force-if-includes' ||
    tok.startsWith('--force-if-includes=') ||
    tok === '--mirror' ||
    /^-[a-zA-Z]*f[a-zA-Z]*$/.test(tok)
  );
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

  let pendingForceAsk: PreToolUseResult | null = null;
  const segments = splitCommandSegments(command);

  for (const segment of segments) {
    let idx = 0;
    while (idx < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[idx].value)) {
      const envReason = checkTokenForForbiddenPath(segment[idx].value, workspaceCwd);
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
          if (nested.decision === 'force_ask' && !pendingForceAsk) {
            pendingForceAsk = nested;
          }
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
        let seenDoubleDash = false;
        for (let i = gitSubcommandIdx + 1; i < segment.length; i++) {
          const tok = segment[i].value;
          if (!seenDoubleDash) {
            if (tok === '--') {
              seenDoubleDash = true;
              continue;
            }
            if (isDangerousPushFlag(tok)) {
              return {
                decision: 'deny',
                reason: `Blocked by safety-gate: dangerous git push flag "${tok}" is not allowed.`,
              };
            }
            if (GIT_PUSH_VALUE_FLAGS.has(tok)) {
              const nextTok = segment[i + 1]?.value;
              if (nextTok !== undefined && nextTok !== '--' && !isDangerousPushFlag(nextTok) && !nextTok.startsWith('+')) {
                i++;
              }
              continue;
            }
            if (tok.startsWith('-')) {
              continue;
            }
          }

          if (tok.startsWith('+')) {
            return {
              decision: 'deny',
              reason: `Blocked by safety-gate: forced refspec "${tok}" in "git push" is not allowed.`,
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
      } else if (gitSubcommand === 'clean') {
        for (let i = gitSubcommandIdx + 1; i < segment.length; i++) {
          const tok = segment[i].value;
          if (tok === '--') break;
          if (tok === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(tok)) {
            return {
              decision: 'deny',
              reason: `Blocked by safety-gate: "git clean ${tok}" wipes untracked files and is not allowed.`,
            };
          }
        }
      } else if (gitSubcommand === 'checkout') {
        let seenDoubleDash = false;
        for (let i = gitSubcommandIdx + 1; i < segment.length; i++) {
          const tok = segment[i].value;
          if (!seenDoubleDash) {
            if (tok === '--') {
              seenDoubleDash = true;
              continue;
            }
            if (GIT_CHECKOUT_VALUE_FLAGS.has(tok)) {
              i++;
              continue;
            }
            if (tok.startsWith('-')) continue;
          }
          if (isWholeTreePathspec(tok)) {
            return {
              decision: 'deny',
              reason: `Blocked by safety-gate: "git checkout" with whole-tree pathspec "${tok}" is not allowed.`,
            };
          }
        }
      } else if (gitSubcommand === 'restore') {
        let seenDoubleDash = false;
        let hasStaged = false;
        let hasWorktree = false;
        let wholeTreeTok: string | null = null;
        for (let i = gitSubcommandIdx + 1; i < segment.length; i++) {
          const tok = segment[i].value;
          if (!seenDoubleDash) {
            if (tok === '--') {
              seenDoubleDash = true;
              continue;
            }
            if (tok === '--staged' || /^-[a-zA-Z]*S[a-zA-Z]*$/.test(tok)) {
              hasStaged = true;
              if (/^-[a-zA-Z]*W[a-zA-Z]*$/.test(tok)) hasWorktree = true;
              continue;
            }
            if (tok === '--worktree' || /^-[a-zA-Z]*W[a-zA-Z]*$/.test(tok)) {
              hasWorktree = true;
              continue;
            }
            if (GIT_RESTORE_VALUE_FLAGS.has(tok)) {
              i++;
              continue;
            }
            if (tok.startsWith('-')) continue;
          }
          if (isWholeTreePathspec(tok)) {
            wholeTreeTok = tok;
          }
        }
        if (wholeTreeTok !== null && (!hasStaged || hasWorktree)) {
          return {
            decision: 'deny',
            reason: `Blocked by safety-gate: "git restore" with whole-tree pathspec "${wholeTreeTok}" is not allowed.`,
          };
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

    const isSearchCommand = SEARCH_COMMANDS.has(cmdBase);
    let hasExplicitSearchPattern = false;
    let hasNoPatternMode = false;
    if (isSearchCommand) {
      for (let i = idx + 1; i < segment.length; i++) {
        const val = segment[i].value;
        const lower = val.toLowerCase();
        if (val === '--') break;
        if (
          val === '-e' ||
          val === '-f' ||
          lower === '--regexp' ||
          lower === '-pattern' ||
          lower === '--file' ||
          val.startsWith('-e=') ||
          val.startsWith('-f=') ||
          lower.startsWith('--regexp=') ||
          lower.startsWith('-pattern=') ||
          lower.startsWith('--file=')
        ) {
          hasExplicitSearchPattern = true;
        }
        if (lower === '--files') {
          hasNoPatternMode = true;
        }
      }
    }

    let consumedPositionalSearchPattern = false;
    let searchSeenDoubleDash = false;
    let searchArgMode: 'none' | 'pattern_only' | 'path_required' | 'other_value' = 'none';

    let ignoreExperiments =
      gitSubcommand !== null && GIT_READ_ONLY_INSPECT_SUBCOMMANDS.has(gitSubcommand);
    if (ignoreExperiments) {
      for (let i = gitSubcommandIdx + 1; i < segment.length; i++) {
        const tok = segment[i].value;
        if (tok === '--') break;
        if (tok === '--no-index' || tok === '--untracked') {
          ignoreExperiments = false;
          break;
        }
      }
    }

    const isHookWriteCmd = HOOK_WRITE_COMMANDS.has(cmdBase);

    // Check remaining tokens for forbidden path references and protected hook writes.
    for (let i = idx + 1; i < segment.length; i++) {
      const tok = segment[i];

      if (
        (tok.redirectTarget || isHookWriteCmd) &&
        isProtectedHookConfigPath(tok.value, workspaceCwd)
      ) {
        if (!pendingForceAsk) {
          pendingForceAsk = {
            decision: 'force_ask',
            reason:
              'Safety-gate: modifying .agents/hooks.json or scripts/hooks/ requires explicit user approval.',
          };
        }
      }

      // Avoid false positives on commit message text in `git commit -m "..."`.
      if (gitSubcommand === 'commit' && i > gitSubcommandIdx) {
        const prev = segment[i - 1]?.value;
        if (prev === '-m' || prev === '--message') continue;
        if (tok.value.startsWith('--message=') || tok.value.startsWith('-m=')) continue;
      }

      // For search tools, only allow experiments/ inside genuine pattern/glob tokens;
      // never skip .env or .durable-mvp/deepseek/ on any token.
      if (isSearchCommand && !tok.redirectTarget) {
        const lowerTok = tok.value.toLowerCase();

        if (searchArgMode !== 'none') {
          const argReason = checkTokenForForbiddenPath(tok.value, workspaceCwd, {
            ignoreExperiments: searchArgMode === 'pattern_only',
          });
          searchArgMode = 'none';
          if (argReason) return {decision: 'deny', reason: argReason};
          continue;
        }

        if (!searchSeenDoubleDash) {
          if (tok.value === '--') {
            searchSeenDoubleDash = true;
            continue;
          }
          if (SEARCH_PATH_FLAGS_EXACT.has(tok.value) || SEARCH_PATH_FLAGS_LOWER.has(lowerTok)) {
            searchArgMode = 'path_required';
            continue;
          }
          if (SEARCH_PATTERN_FLAGS_EXACT.has(tok.value) || SEARCH_PATTERN_FLAGS_LOWER.has(lowerTok)) {
            searchArgMode = 'pattern_only';
            continue;
          }
          if (
            lowerTok.startsWith('--regexp=') ||
            lowerTok.startsWith('-pattern=') ||
            lowerTok.startsWith('--glob=') ||
            lowerTok.startsWith('--iglob=') ||
            lowerTok.startsWith('-notmatch=') ||
            tok.value.startsWith('-e=') ||
            tok.value.startsWith('-g=')
          ) {
            const flagReason = checkTokenForForbiddenPath(tok.value, workspaceCwd, {
              ignoreExperiments: true,
            });
            if (flagReason) return {decision: 'deny', reason: flagReason};
            continue;
          }
          if (
            SEARCH_OTHER_VALUE_FLAGS_EXACT.has(tok.value) ||
            SEARCH_OTHER_VALUE_FLAGS_LOWER.has(lowerTok)
          ) {
            searchArgMode = 'other_value';
            continue;
          }
          if (tok.value.startsWith('-')) {
            const flagReason = checkTokenForForbiddenPath(tok.value, workspaceCwd, {
              ignoreExperiments: false,
            });
            if (flagReason) return {decision: 'deny', reason: flagReason};
            continue;
          }
        }

        if (!hasExplicitSearchPattern && !hasNoPatternMode && !consumedPositionalSearchPattern) {
          consumedPositionalSearchPattern = true;
          const patternReason = checkTokenForForbiddenPath(tok.value, workspaceCwd, {
            ignoreExperiments: true,
          });
          if (patternReason) return {decision: 'deny', reason: patternReason};
          continue;
        }
      }

      const pathReason = checkTokenForForbiddenPath(tok.value, workspaceCwd, {ignoreExperiments});
      if (pathReason) return {decision: 'deny', reason: pathReason};

      // Check inline script strings (`node -e "..."` / `python -c "..."`) for forbidden path literals.
      if (isInlineCodeFlag(cmdBase, segment[i - 1]?.value ?? '')) {
        for (const fragment of tok.value.split(/[\s'"(),;]+/)) {
          if (!fragment) continue;
          const inlineReason = findForbiddenPathReason(fragment, workspaceCwd, {ignoreExperiments});
          if (inlineReason) return {decision: 'deny', reason: inlineReason};
        }
      }
    }
  }

  return pendingForceAsk ?? {decision: 'allow'};
}

/** Evaluate a PreToolUse hook payload and return an allow/deny/force_ask decision. */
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
      const reason = findForbiddenPathReason(filePath, workspaceCwd);
      if (reason) return {decision: 'deny', reason};
      if (
        (toolName === 'edit_file' || toolName === 'write_file') &&
        isProtectedHookConfigPath(filePath, workspaceCwd)
      ) {
        return {
          decision: 'force_ask',
          reason:
            'Safety-gate: modifying .agents/hooks.json or scripts/hooks/ requires explicit user approval.',
        };
      }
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
