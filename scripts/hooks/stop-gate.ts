import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface StopHookPayload {
  executionNum?: number;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
  cwd?: string;
  workspacePaths?: string[];
  hookEventName?: string;
  [key: string]: unknown;
}

export interface FastCheckOutput {
  status: number | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
}

export interface StopHookDeps {
  getGitStatusPorcelain?: (cwd: string) => string | null;
  runFastCheck?: (cwd: string) => FastCheckOutput;
}

export type StopHookResult =
  | {decision: 'allow'}
  | {decision: 'continue'; reason: string};

const WATCHED_EXTENSIONS = new Set([
  '.ts',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.html',
  '.css',
  '.json',
  '.md',
  '.yml',
  '.yaml',
]);

const MAX_OUTPUT_CHARS = 4000;

function defaultGetGitStatusPorcelain(cwd: string): string | null {
  const result = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) return null;
  return result.stdout;
}

function defaultRunFastCheck(cwd: string): FastCheckOutput {
  const result = spawnSync(process.execPath, ['scripts/check.ts', '--fast'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  };
}

function extractPorcelainPaths(line: string): string[] {
  if (line.length < 4) return [];
  const body = line.slice(3).trim();
  if (!body) return [];

  const parts = body.includes(' -> ') ? body.split(' -> ') : [body];
  return parts.map(part => part.replace(/^"+|"+$/g, '').trim()).filter(Boolean);
}

/** Return true if `git status --porcelain` lists any modified or untracked code/doc/config file. */
export function hasWatchedChanges(porcelainOutput: string): boolean {
  for (const rawLine of porcelainOutput.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    for (const filePath of extractPorcelainPaths(line)) {
      const ext = path.extname(filePath).toLowerCase();
      if (WATCHED_EXTENSIONS.has(ext)) {
        return true;
      }
    }
  }
  return false;
}

function formatFailureOutput(output: FastCheckOutput): string {
  const parts = [output.stdout?.trim(), output.stderr?.trim(), output.error?.message?.trim()].filter(
    (part): part is string => Boolean(part),
  );
  const combined = parts.join('\n').trim() || `Exit code ${output.status ?? 'unknown'}`;
  if (combined.length <= MAX_OUTPUT_CHARS) return combined;
  return '...\n' + combined.slice(combined.length - MAX_OUTPUT_CHARS);
}

/** Evaluate a Stop hook payload and run fast verification when code/doc/config files changed. */
export function evaluateStopHook(
  payload: StopHookPayload,
  deps: StopHookDeps = {},
): StopHookResult {
  // Single-shot circuit breaker: never block twice on the same turn.
  if (payload?.continuationActive === true) {
    return {decision: 'allow'};
  }

  // Only gate normal model completions (NO_TOOL_CALL); do not override errors/cancellations/limits.
  if (
    typeof payload?.terminationReason === 'string' &&
    payload.terminationReason.length > 0 &&
    payload.terminationReason !== 'NO_TOOL_CALL'
  ) {
    return {decision: 'allow'};
  }

  const workspaceRoot = payload?.workspacePaths?.[0] ?? payload?.cwd;
  if (!workspaceRoot) {
    return {decision: 'allow'};
  }

  const getStatus = deps.getGitStatusPorcelain ?? defaultGetGitStatusPorcelain;
  const porcelain = getStatus(workspaceRoot);
  if (porcelain === null || !hasWatchedChanges(porcelain)) {
    return {decision: 'allow'};
  }

  const runCheck = deps.runFastCheck ?? defaultRunFastCheck;
  const checkResult = runCheck(workspaceRoot);
  if (checkResult.status === 0) {
    return {decision: 'allow'};
  }

  const trimmedOutput = formatFailureOutput(checkResult);
  return {
    decision: 'continue',
    reason:
      "Fast harness/typecheck failed before stopping. Fix issues caused by this turn's changes and re-run `npm run check:fast`. If a failure comes from pre-existing user changes unrelated to this turn, do NOT modify or overwrite those files—report the failure to the user instead:\n" +
      trimmedOutput,
  };
}

function runCli(): number {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch (err) {
    console.error('[stop-gate] failed reading stdin, failing safe:', err);
    process.stdout.write(JSON.stringify({decision: 'allow'}) + '\n');
    return 0;
  }

  if (!raw.trim()) {
    console.error('[stop-gate] empty stdin, failing safe.');
    process.stdout.write(JSON.stringify({decision: 'allow'}) + '\n');
    return 0;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error('[stop-gate] invalid JSON on stdin, failing safe:', err);
    process.stdout.write(JSON.stringify({decision: 'allow'}) + '\n');
    return 0;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.error('[stop-gate] non-object payload on stdin, failing safe.');
    process.stdout.write(JSON.stringify({decision: 'allow'}) + '\n');
    return 0;
  }

  const result = evaluateStopHook(parsed as StopHookPayload);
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
