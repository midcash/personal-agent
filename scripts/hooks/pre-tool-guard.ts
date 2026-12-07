/**
 * PreToolUse safety-gate hook.
 *
 * Boundary & ceiling:
 * - File tools (`read_file`, `edit_file`, `write_file`): strict, normalized path enforcement
 *   blocking `.env*` (except `.env.example`), `.durable-mvp/deepseek/`, and repo-root `experiments/`,
 *   and requiring `force_ask` on edits to `.agents/hooks.json` or `scripts/hooks/`.
 * - `run_command`: high-confidence guardrail against accidental destructive git commands,
 *   direct literal `.env`/`.durable-mvp/deepseek/` access, and writes to hook config/scripts.
 *   It is NOT a shell security sandbox — variable expansion, encoding, aliases, or indirect
 *   shell reads of `experiments/` are handled by Antigravity's OS sandbox and permission policy.
 */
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
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--exec-path', '--config-env',
]);
const GIT_PUSH_VALUE_FLAGS = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);
const GIT_CHECKOUT_VALUE_FLAGS = new Set(['-b', '-B', '--orphan', '--conflict']);
const GIT_RESTORE_VALUE_FLAGS = new Set(['-s', '--source', '--conflict']);
const SHELL_WRAPPERS = new Set(['cmd', 'cmd.exe', 'sh', 'bash', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe']);
const HOOK_WRITE_COMMANDS = new Set([
  'rm', 'del', 'erase', 'remove-item', 'ri', 'mv', 'move', 'move-item', 'mi',
  'cp', 'copy', 'copy-item', 'cpi', 'tee', 'set-content', 'sc', 'add-content', 'ac', 'out-file',
]);
const HOOK_APPROVAL_REASON =
  'Safety-gate: modifying .agents/hooks.json or scripts/hooks/ requires explicit user approval.';

interface CommandToken {
  value: string;
  redirectTarget: boolean;
}

/** Return the active Git branch name in `cwd`, or `null` if unavailable. */
export function getCurrentBranch(cwd?: string): string | null {
  const res = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: cwd || undefined,
    encoding: 'utf8',
    windowsHide: true,
  });
  return res.status === 0 ? res.stdout.trim() || null : null;
}

function getFirstStringArg(args: Record<string, unknown> | undefined, keys: readonly string[]): string | null {
  if (!args) return null;
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) return val;
  }
  return null;
}

function normalizePath(rawPath: string): string {
  return rawPath.trim().replace(/^['"]+|['"]+$/g, '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function resolveRelativeFromWorkspace(normPath: string, workspaceRoot: string): string {
  const normRoot = normalizePath(workspaceRoot);
  const ops = normRoot.startsWith('/') ? path.posix : path.win32;
  const resolvedRoot = ops.resolve(normRoot);
  return normalizePath(ops.relative(resolvedRoot, ops.resolve(resolvedRoot, normPath)));
}

/** Check whether a path targets `.env*` (except `.env.example`), `.durable-mvp/deepseek/`, or `experiments/`. */
export function findForbiddenPathReason(
  rawPath: string,
  workspaceRoot?: string,
  options: {includeExperiments?: boolean} = {},
): string | null {
  const norm = normalizePath(rawPath);
  if (!norm) return null;
  const collapsed = normalizePath(path.posix.normalize(norm));

  for (const candidate of [norm, collapsed]) {
    for (const seg of candidate.split('/')) {
      const lower = seg.toLowerCase();
      if (lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example')) {
        return `Blocked by safety-gate: "${rawPath}" references a protected .env file (only .env.example is allowed).`;
      }
    }
    if (/(^|\/)\.durable-mvp\/deepseek(\/|$)/i.test(candidate)) {
      return `Blocked by safety-gate: "${rawPath}" touches .durable-mvp/deepseek/, which is reserved for user real-model data.`;
    }
  }

  if (options.includeExperiments !== false) {
    const hitsExperiments = workspaceRoot
      ? (() => {
          const rel = resolveRelativeFromWorkspace(norm, workspaceRoot).toLowerCase();
          return rel === 'experiments' || rel.startsWith('experiments/');
        })()
      : !/(^|\/)node_modules(\/|$)/i.test(collapsed) && /(^|\/)experiments(\/|$)/i.test(collapsed);
    if (hitsExperiments) {
      return `Blocked by safety-gate: "${rawPath}" touches experiments/, which may contain untracked local data.`;
    }
  }

  return null;
}

function isProtectedHookConfigPath(rawPath: string, workspaceRoot?: string): boolean {
  const norm = normalizePath(rawPath);
  if (!norm) return false;
  if (workspaceRoot) {
    const rel = resolveRelativeFromWorkspace(norm, workspaceRoot).toLowerCase();
    if (rel === '.agents/hooks.json' || rel === 'scripts/hooks' || rel.startsWith('scripts/hooks/')) {
      return true;
    }
  }
  const collapsed = normalizePath(path.posix.normalize(norm)).toLowerCase();
  return /(^|\/)\.agents\/hooks\.json$/i.test(collapsed) || /(^|\/)scripts\/hooks(\/|$)/i.test(collapsed);
}

function splitCommandSegments(command: string): CommandToken[][] {
  const segments: CommandToken[][] = [];
  let current: CommandToken[] = [];
  let buf = '';
  let hasTok = false;
  let nextRedirect = false;
  let quote: '"' | "'" | null = null;

  const pushTok = () => {
    if (!hasTok) return;
    current.push({value: buf, redirectTarget: nextRedirect});
    buf = '';
    hasTok = false;
    nextRedirect = false;
  };
  const pushSeg = () => {
    pushTok();
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
    nextRedirect = false;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1] ?? '';
    if (quote !== null) {
      if (quote === '"' && ch === '\\' && (next === '"' || next === '\\')) {
        buf += next;
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        buf += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasTok = true;
    } else if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      pushSeg();
      i++;
    } else if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
      pushSeg();
    } else if (ch === '>') {
      pushTok();
      nextRedirect = true;
      if (next === '>') i++;
    } else if (ch === '<' || ch === ' ' || ch === '\t') {
      pushTok();
    } else {
      hasTok = true;
      buf += ch;
    }
  }
  pushSeg();
  return segments;
}

const isWholeTreePathspec = (tok: string) => ['.', './', '.\\', ':/'].includes(tok.trim());
const isDangerousPushFlag = (tok: string) =>
  /^--(force|force-with-lease|force-if-includes)(=|$)/.test(tok) ||
  tok === '--mirror' ||
  /^-[a-zA-Z]*f[a-zA-Z]*$/.test(tok);

function checkGitSegment(
  segment: CommandToken[],
  startIdx: number,
  workspaceCwd: string | undefined,
  resolveBranch: (cwd?: string) => string | null,
): {result: PreToolUseResult | null; subcommand: string | null; subcommandIdx: number} {
  let subcommand: string | null = null;
  let subcommandIdx = -1;
  let gitDir = workspaceCwd;

  for (let i = startIdx + 1; i < segment.length; i++) {
    const tok = segment[i].value;
    if (tok === '--') break;
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      if (tok === '-C' && i + 1 < segment.length) {
        gitDir = gitDir ? path.resolve(gitDir, segment[i + 1].value) : segment[i + 1].value;
      }
      i++;
      continue;
    }
    if (tok.startsWith('-')) {
      if (tok.startsWith('-C') && tok.length > 2) {
        gitDir = gitDir ? path.resolve(gitDir, tok.slice(2)) : tok.slice(2);
      }
      continue;
    }
    subcommand = tok.toLowerCase();
    subcommandIdx = i;
    break;
  }

  const deny = (reason: string) => ({result: {decision: 'deny' as const, reason}, subcommand, subcommandIdx});
  const args = segment.slice(subcommandIdx + 1).map(t => t.value);

  if (subcommand === 'push') {
    let afterDash = false;
    for (let i = 0; i < args.length; i++) {
      const tok = args[i];
      if (!afterDash) {
        if (tok === '--') {
          afterDash = true;
          continue;
        }
        if (isDangerousPushFlag(tok)) {
          return deny(`Blocked by safety-gate: dangerous git push flag "${tok}" is not allowed.`);
        }
        if (GIT_PUSH_VALUE_FLAGS.has(tok)) {
          const next = args[i + 1];
          if (next !== undefined && next !== '--' && !isDangerousPushFlag(next) && !next.startsWith('+')) i++;
          continue;
        }
        if (tok.startsWith('-')) continue;
      }
      if (tok.startsWith('+')) {
        return deny(`Blocked by safety-gate: forced refspec "${tok}" in "git push" is not allowed.`);
      }
    }
  } else if (subcommand === 'reset') {
    for (const tok of args) {
      if (tok === '--') break;
      if (tok === '--hard') return deny('Blocked by safety-gate: "git reset --hard" is not allowed.');
    }
  } else if (subcommand === 'clean') {
    for (const tok of args) {
      if (tok === '--') break;
      if (tok === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(tok)) {
        return deny(`Blocked by safety-gate: "git clean ${tok}" wipes untracked files and is not allowed.`);
      }
    }
  } else if (subcommand === 'checkout') {
    let afterDash = false;
    for (let i = 0; i < args.length; i++) {
      const tok = args[i];
      if (!afterDash) {
        if (tok === '--') {
          afterDash = true;
          continue;
        }
        if (GIT_CHECKOUT_VALUE_FLAGS.has(tok)) {
          i++;
          continue;
        }
        if (tok.startsWith('-')) continue;
      }
      if (isWholeTreePathspec(tok)) {
        return deny(`Blocked by safety-gate: "git checkout" with whole-tree pathspec "${tok}" is not allowed.`);
      }
    }
  } else if (subcommand === 'restore') {
    let afterDash = false;
    let hasStaged = false;
    let hasWorktree = false;
    let wholeTreeTok: string | null = null;
    for (let i = 0; i < args.length; i++) {
      const tok = args[i];
      if (!afterDash) {
        if (tok === '--') {
          afterDash = true;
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
      if (isWholeTreePathspec(tok)) wholeTreeTok = tok;
    }
    if (wholeTreeTok !== null && (!hasStaged || hasWorktree)) {
      return deny(`Blocked by safety-gate: "git restore" with whole-tree pathspec "${wholeTreeTok}" is not allowed.`);
    }
  } else if (subcommand === 'commit' && resolveBranch(gitDir) === 'main') {
    return deny('Blocked by safety-gate: direct "git commit" on branch "main" is not allowed. Create a feature branch first.');
  }

  return {result: null, subcommand, subcommandIdx};
}

function checkCmdTokenPath(tokenValue: string, workspaceCwd?: string): string | null {
  const opts = {includeExperiments: false};
  const direct = findForbiddenPathReason(tokenValue, workspaceCwd, opts);
  if (direct) return direct;
  const eqIdx = tokenValue.indexOf('=');
  if (eqIdx > 0 && eqIdx < tokenValue.length - 1) {
    return findForbiddenPathReason(tokenValue.slice(eqIdx + 1), workspaceCwd, opts);
  }
  return null;
}

function evaluateCommandText(
  command: string,
  workspaceCwd: string | undefined,
  resolveBranch: (cwd?: string) => string | null,
  depth = 0,
): PreToolUseResult {
  if (depth > 3) return {decision: 'allow'};
  let pendingForceAsk: PreToolUseResult | null = null;

  for (const segment of splitCommandSegments(command)) {
    let idx = 0;
    while (idx < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[idx].value)) {
      const reason = checkCmdTokenPath(segment[idx].value, workspaceCwd);
      if (reason) return {decision: 'deny', reason};
      idx++;
    }
    if (idx >= segment.length) continue;

    const cmdBase = path.posix.basename(normalizePath(segment[idx].value)).toLowerCase();

    if (SHELL_WRAPPERS.has(cmdBase)) {
      for (let i = idx + 1; i < segment.length - 1; i++) {
        const flag = segment[i].value.toLowerCase();
        if (flag === '/c' || flag === '/k' || flag === '-c' || flag === '-command') {
          const nested = evaluateCommandText(segment[i + 1].value, workspaceCwd, resolveBranch, depth + 1);
          if (nested.decision === 'deny') return nested;
          if (nested.decision === 'force_ask' && !pendingForceAsk) pendingForceAsk = nested;
        }
      }
    }

    let gitSub: string | null = null;
    let gitSubIdx = -1;
    if (cmdBase === 'git' || cmdBase === 'git.exe') {
      const gitCheck = checkGitSegment(segment, idx, workspaceCwd, resolveBranch);
      if (gitCheck.result) return gitCheck.result;
      gitSub = gitCheck.subcommand;
      gitSubIdx = gitCheck.subcommandIdx;
    }

    const isHookWriteCmd = HOOK_WRITE_COMMANDS.has(cmdBase);
    for (let i = idx + 1; i < segment.length; i++) {
      const tok = segment[i];
      if ((tok.redirectTarget || isHookWriteCmd) && isProtectedHookConfigPath(tok.value, workspaceCwd)) {
        pendingForceAsk ??= {decision: 'force_ask', reason: HOOK_APPROVAL_REASON};
      }
      if (gitSub === 'commit' && i > gitSubIdx) {
        const prev = segment[i - 1]?.value;
        if (prev === '-m' || prev === '--message' || tok.value.startsWith('--message=') || tok.value.startsWith('-m=')) {
          continue;
        }
      }
      const pathReason = checkCmdTokenPath(tok.value, workspaceCwd);
      if (pathReason) return {decision: 'deny', reason: pathReason};

      const prevFlag = (segment[i - 1]?.value ?? '').toLowerCase();
      const isInlineEval =
        ((cmdBase === 'node' || cmdBase === 'node.exe') && ['-e', '--eval', '-p', '--print'].includes(prevFlag)) ||
        (cmdBase.startsWith('python') && prevFlag === '-c');
      if (isInlineEval) {
        for (const fragment of tok.value.split(/[\s'"(),;]+/)) {
          const inlineReason = findForbiddenPathReason(fragment, workspaceCwd, {includeExperiments: false});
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
  const workspaceCwd = payload?.cwd || payload?.workspacePaths?.[0];

  if (FILE_TOOLS.has(toolName)) {
    const filePath = getFirstStringArg(args, FILE_PATH_ARG_KEYS);
    if (filePath) {
      const reason = findForbiddenPathReason(filePath, workspaceCwd);
      if (reason) return {decision: 'deny', reason};
      if ((toolName === 'edit_file' || toolName === 'write_file') && isProtectedHookConfigPath(filePath, workspaceCwd)) {
        return {decision: 'force_ask', reason: HOOK_APPROVAL_REASON};
      }
    }
    return {decision: 'allow'};
  }

  if (toolName === 'run_command') {
    const command = getFirstStringArg(args, COMMAND_ARG_KEYS);
    if (command) return evaluateCommandText(command, workspaceCwd, opts.getCurrentBranch ?? getCurrentBranch);
  }

  return {decision: 'allow'};
}

function runCli(): number {
  let result: PreToolUseResult = {decision: 'allow'};
  try {
    const raw = fs.readFileSync(0, 'utf8');
    if (raw.trim()) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        result = evaluatePreToolUse(parsed as PreToolUsePayload);
      } else {
        console.error('[pre-tool-guard] non-object payload on stdin, failing safe.');
      }
    } else {
      console.error('[pre-tool-guard] empty stdin, failing safe.');
    }
  } catch (err) {
    console.error('[pre-tool-guard] failed parsing stdin, failing safe:', err);
  }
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
