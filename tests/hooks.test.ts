import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, test} from 'node:test';
import {evaluatePreToolUse} from '../scripts/hooks/pre-tool-guard.ts';
import {evaluateStopHook, hasWatchedChanges} from '../scripts/hooks/stop-gate.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const AGENTS_DIR = path.join(REPO_ROOT, '.agents');

function runHookCli(
  relativeCommandScript: string,
  stdinInput: string,
  cwd = AGENTS_DIR,
): {status: number | null; stdout: string; stderr: string} {
  const result = spawnSync(process.execPath, [relativeCommandScript], {
    cwd,
    input: stdinInput,
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe('hooks.json configuration', () => {
  test('matches Antigravity hooks.json contract and points to existing scripts from .agents/', () => {
    const hooksPath = path.join(AGENTS_DIR, 'hooks.json');
    const raw = fs.readFileSync(hooksPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, Record<string, unknown>>;

    const safetyPreToolUse = parsed['safety-gate']?.PreToolUse as Array<{
      matcher: string;
      hooks: Array<{type: string; command: string; timeout?: number}>;
    }>;
    assert.equal(Array.isArray(safetyPreToolUse), true);
    assert.equal(safetyPreToolUse[0].matcher, 'read_file|edit_file|write_file|run_command');
    assert.equal(safetyPreToolUse[0].hooks[0].command, 'node ../scripts/hooks/pre-tool-guard.ts');

    const stopHandlers = parsed['stop-check']?.Stop as Array<{
      type: string;
      command: string;
      timeout?: number;
    }>;
    assert.equal(Array.isArray(stopHandlers), true);
    assert.equal(stopHandlers[0].command, 'node ../scripts/hooks/stop-gate.ts');

    assert.equal(
      fs.existsSync(path.resolve(AGENTS_DIR, '../scripts/hooks/pre-tool-guard.ts')),
      true,
    );
    assert.equal(fs.existsSync(path.resolve(AGENTS_DIR, '../scripts/hooks/stop-gate.ts')), true);
  });
});

describe('pre-tool-guard (pure evaluation)', () => {
  for (const toolName of ['read_file', 'edit_file', 'write_file']) {
    for (const argKey of ['Path', 'filePath', 'path']) {
      test(`${toolName} (${argKey}) denies .env variants and allows .env.example`, () => {
        for (const blocked of ['.env', '/repo/.env', 'C:\\repo\\.env', '.env.local', '.env.DEEPSEEK']) {
          const res = evaluatePreToolUse({
            toolCall: {name: toolName, args: {[argKey]: blocked}},
          });
          assert.equal(res.decision, 'deny', `expected deny for ${blocked}`);
        }

        for (const allowed of [
          '.env.example',
          '/.env.example',
          'C:\\repo\\.env.example',
          'durable_mvp/env.ts',
        ]) {
          const res = evaluatePreToolUse({
            toolCall: {name: toolName, args: {[argKey]: allowed}},
          });
          assert.equal(res.decision, 'allow', `expected allow for ${allowed}`);
        }
      });
    }
  }

  test('file tools deny .durable-mvp/deepseek and experiments/ while allowing normal paths', () => {
    const blockedPaths = [
      '.durable-mvp/deepseek',
      '.durable-mvp/deepseek/personal.sqlite',
      'F:\\repo\\.durable-mvp\\deepseek\\store.db',
      'experiments/',
      'experiments/secret.json',
      'F:\\repo\\experiments\\run1\\log.txt',
    ];
    for (const target of blockedPaths) {
      const res = evaluatePreToolUse({
        toolCall: {name: 'read_file', args: {Path: target}},
      });
      assert.equal(res.decision, 'deny', `expected deny for ${target}`);
    }

    const allowedPaths = [
      '.durable-mvp/offline/personal.sqlite',
      'tests/experiments.test.ts',
      'durable_mvp/calendar.ts',
    ];
    for (const target of allowedPaths) {
      const res = evaluatePreToolUse({
        toolCall: {name: 'read_file', args: {Path: target}},
      });
      assert.equal(res.decision, 'allow', `expected allow for ${target}`);
    }
  });

  test('run_command denies force push and git reset --hard', () => {
    const blockedCommands = [
      'git push --force',
      'git push -f origin feat',
      'git push --force-with-lease origin feat',
      'git -C subdir push -f',
      'git reset --hard',
      'git reset --hard HEAD~1',
      'cmd /c "git reset --hard"',
    ];
    for (const cmd of blockedCommands) {
      const res = evaluatePreToolUse({
        toolCall: {name: 'run_command', args: {CommandLine: cmd}},
      });
      assert.equal(res.decision, 'deny', `expected deny for ${cmd}`);
    }

    const allowedCommands = [
      'git push origin chore/workflow-improvements',
      'git reset --soft HEAD~1',
      'git status --short --branch',
      'npm run check',
    ];
    for (const cmd of allowedCommands) {
      const res = evaluatePreToolUse({
        toolCall: {name: 'run_command', args: {command: cmd}},
      });
      assert.equal(res.decision, 'allow', `expected allow for ${cmd}`);
    }
  });

  test('run_command denies git commit on main and allows commit on feature branch', () => {
    const onMain = evaluatePreToolUse(
      {
        cwd: REPO_ROOT,
        toolCall: {name: 'run_command', args: {CommandLine: 'git commit -m "wip"'}},
      },
      {getCurrentBranch: () => 'main'},
    );
    assert.equal(onMain.decision, 'deny');

    const onFeature = evaluatePreToolUse(
      {
        workspacePaths: [REPO_ROOT],
        toolCall: {
          name: 'run_command',
          args: {CommandLine: 'git commit -m "mention git push --force and experiments/"'},
        },
      },
      {getCurrentBranch: () => 'chore/workflow-improvements'},
    );
    assert.equal(onFeature.decision, 'allow');
  });

  test('run_command denies forbidden path references without false positives', () => {
    const blocked = [
      'cat .env',
      'type .\\.env',
      'Get-Content .env.local',
      'cat<.env',
      'ls .durable-mvp/deepseek',
      'node durable_mvp/server.ts --data=.durable-mvp/deepseek',
      'ls experiments/',
      'cat experiments/data.json',
      'node -e "fs.readFileSync(\'.env\')"',
    ];
    for (const cmd of blocked) {
      const res = evaluatePreToolUse({
        toolCall: {name: 'run_command', args: {CommandLine: cmd}},
      });
      assert.equal(res.decision, 'deny', `expected deny for ${cmd}`);
    }

    const allowed = [
      'cat .env.example',
      'git diff .env.example',
      'npm run check',
      'npm.cmd run check:fast',
      'git status',
      'node --test tests/hooks.test.ts',
      'node durable_mvp/server.ts --data .durable-mvp/offline',
    ];
    for (const cmd of allowed) {
      const res = evaluatePreToolUse({
        toolCall: {name: 'run_command', args: {CommandLine: cmd}},
      });
      assert.equal(res.decision, 'allow', `expected allow for ${cmd}`);
    }
  });
});

describe('pre-tool-guard CLI from .agents/ CWD', () => {
  test('fails safe on empty or malformed stdin', () => {
    for (const badInput of ['', '   ', '{not-json', '["array"]']) {
      const res = runHookCli('../scripts/hooks/pre-tool-guard.ts', badInput);
      assert.equal(res.status, 0);
      assert.deepEqual(JSON.parse(res.stdout), {decision: 'allow'});
    }
  });

  test('denies .env and force push while allowing .env.example and npm run check', () => {
    const denyEnv = runHookCli(
      '../scripts/hooks/pre-tool-guard.ts',
      JSON.stringify({toolCall: {name: 'read_file', args: {Path: '.env'}}}),
    );
    assert.equal(denyEnv.status, 0);
    assert.equal((JSON.parse(denyEnv.stdout) as {decision: string}).decision, 'deny');

    const allowExample = runHookCli(
      '../scripts/hooks/pre-tool-guard.ts',
      JSON.stringify({toolCall: {name: 'read_file', args: {Path: '.env.example'}}}),
    );
    assert.equal(allowExample.status, 0);
    assert.deepEqual(JSON.parse(allowExample.stdout), {decision: 'allow'});

    const denyForce = runHookCli(
      '../scripts/hooks/pre-tool-guard.ts',
      JSON.stringify({toolCall: {name: 'run_command', args: {CommandLine: 'git push --force'}}}),
    );
    assert.equal(denyForce.status, 0);
    assert.equal((JSON.parse(denyForce.stdout) as {decision: string}).decision, 'deny');

    const allowCheck = runHookCli(
      '../scripts/hooks/pre-tool-guard.ts',
      JSON.stringify({toolCall: {name: 'run_command', args: {CommandLine: 'npm run check'}}}),
    );
    assert.equal(allowCheck.status, 0);
    assert.deepEqual(JSON.parse(allowCheck.stdout), {decision: 'allow'});
  });
});

describe('stop-gate (pure evaluation)', () => {
  test('allows immediately when continuationActive is true (circuit breaker)', () => {
    let called = false;
    const res = evaluateStopHook(
      {continuationActive: true, terminationReason: 'NO_TOOL_CALL', workspacePaths: [REPO_ROOT]},
      {
        getGitStatusPorcelain: () => {
          called = true;
          return ' M scripts/check.ts\n';
        },
        runFastCheck: () => {
          called = true;
          return {status: 1, stderr: 'should not run'};
        },
      },
    );
    assert.deepEqual(res, {decision: 'allow'});
    assert.equal(called, false);
  });

  test('allows immediately when terminationReason is defined and not NO_TOOL_CALL', () => {
    for (const reason of ['ERROR', 'USER_CANCELED', 'MAX_INVOCATIONS', 'TERMINAL_CUSTOM_HOOK']) {
      let called = false;
      const res = evaluateStopHook(
        {terminationReason: reason, workspacePaths: [REPO_ROOT]},
        {
          getGitStatusPorcelain: () => {
            called = true;
            return ' M scripts/check.ts\n';
          },
        },
      );
      assert.deepEqual(res, {decision: 'allow'});
      assert.equal(called, false);
    }
  });

  test('allows immediately on clean tree or non-watched file extensions', () => {
    for (const statusOut of ['', '?? notes.txt\n', ' M data/personal.sqlite\n']) {
      let ranFast = false;
      const res = evaluateStopHook(
        {terminationReason: 'NO_TOOL_CALL', cwd: REPO_ROOT},
        {
          getGitStatusPorcelain: () => statusOut,
          runFastCheck: () => {
            ranFast = true;
            return {status: 1};
          },
        },
      );
      assert.deepEqual(res, {decision: 'allow'});
      assert.equal(ranFast, false);
    }
  });

  test('hasWatchedChanges recognizes all code/doc/config extensions including renames', () => {
    assert.equal(hasWatchedChanges('R  old.txt -> new.ts\n'), true);
    assert.equal(hasWatchedChanges('?? .agents/hooks.json\n'), true);
    assert.equal(hasWatchedChanges(' M .github/workflows/ci.yml\n'), true);
    assert.equal(hasWatchedChanges('?? scratch.log\n'), false);
  });

  test('returns continue with output when fast check fails and allow when it passes', () => {
    const failRes = evaluateStopHook(
      {terminationReason: 'NO_TOOL_CALL', workspacePaths: [REPO_ROOT]},
      {
        getGitStatusPorcelain: () => ' M scripts/hooks/stop-gate.ts\n',
        runFastCheck: () => ({status: 1, stdout: 'tsc error TS2322'}),
      },
    );
    assert.equal(failRes.decision, 'continue');
    if (failRes.decision === 'continue') {
      assert.ok(failRes.reason.includes('npm run check:fast'));
      assert.ok(failRes.reason.includes('tsc error TS2322'));
    }

    const passRes = evaluateStopHook(
      {terminationReason: 'NO_TOOL_CALL', workspacePaths: [REPO_ROOT]},
      {
        getGitStatusPorcelain: () => ' M scripts/hooks/stop-gate.ts\n',
        runFastCheck: () => ({status: 0, stdout: 'ok'}),
      },
    );
    assert.deepEqual(passRes, {decision: 'allow'});
  });
});

describe('stop-gate CLI from .agents/ CWD', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  function createTempGitWorkspace(checkExitCode: number, checkOutput: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-gate-e2e-'));
    tempDirs.push(dir);

    const init = spawnSync('git', ['init'], {cwd: dir, encoding: 'utf8', windowsHide: true});
    assert.equal(init.status, 0, init.stderr);
    spawnSync('git', ['config', 'user.email', 'test@example.com'], {cwd: dir, windowsHide: true});
    spawnSync('git', ['config', 'user.name', 'Test'], {cwd: dir, windowsHide: true});

    fs.mkdirSync(path.join(dir, 'scripts'), {recursive: true});
    fs.writeFileSync(
      path.join(dir, 'scripts/check.ts'),
      `console.log(${JSON.stringify(checkOutput)});\nprocess.exit(${checkExitCode});\n`,
      'utf8',
    );
    spawnSync('git', ['add', '.'], {cwd: dir, windowsHide: true});
    const commit = spawnSync('git', ['commit', '-m', 'init'], {
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(commit.status, 0, commit.stderr);
    return dir;
  }

  test('fails safe on malformed stdin and honors circuit breaker / terminationReason', () => {
    const malformed = runHookCli('../scripts/hooks/stop-gate.ts', 'bad json');
    assert.equal(malformed.status, 0);
    assert.deepEqual(JSON.parse(malformed.stdout), {decision: 'allow'});

    const circuit = runHookCli(
      '../scripts/hooks/stop-gate.ts',
      JSON.stringify({continuationActive: true, workspacePaths: [REPO_ROOT]}),
    );
    assert.equal(circuit.status, 0);
    assert.deepEqual(JSON.parse(circuit.stdout), {decision: 'allow'});

    const aborted = runHookCli(
      '../scripts/hooks/stop-gate.ts',
      JSON.stringify({terminationReason: 'USER_CANCELED', workspacePaths: [REPO_ROOT]}),
    );
    assert.equal(aborted.status, 0);
    assert.deepEqual(JSON.parse(aborted.stdout), {decision: 'allow'});
  });

  test('runs scripts/check.ts --fast in workspace root only when watched files changed', () => {
    const failRepo = createTempGitWorkspace(1, 'TYPECHECK_FAIL_MARKER');

    // Clean repo -> allow
    const cleanOut = runHookCli(
      '../scripts/hooks/stop-gate.ts',
      JSON.stringify({terminationReason: 'NO_TOOL_CALL', workspacePaths: [failRepo]}),
    );
    assert.equal(cleanOut.status, 0);
    assert.deepEqual(JSON.parse(cleanOut.stdout), {decision: 'allow'});

    // Unwatched file -> allow
    fs.writeFileSync(path.join(failRepo, 'notes.txt'), 'ignored\n', 'utf8');
    const txtOut = runHookCli(
      '../scripts/hooks/stop-gate.ts',
      JSON.stringify({terminationReason: 'NO_TOOL_CALL', workspacePaths: [failRepo]}),
    );
    assert.equal(txtOut.status, 0);
    assert.deepEqual(JSON.parse(txtOut.stdout), {decision: 'allow'});

    // Watched .ts file + failing fast check -> continue
    fs.writeFileSync(path.join(failRepo, 'changed.ts'), 'export const x = 1;\n', 'utf8');
    const failOut = runHookCli(
      '../scripts/hooks/stop-gate.ts',
      JSON.stringify({terminationReason: 'NO_TOOL_CALL', workspacePaths: [failRepo]}),
    );
    assert.equal(failOut.status, 0);
    const parsedFail = JSON.parse(failOut.stdout) as {decision: string; reason?: string};
    assert.equal(parsedFail.decision, 'continue');
    assert.ok(parsedFail.reason?.includes('TYPECHECK_FAIL_MARKER'));

    // Watched .ts file + passing fast check -> allow
    const passRepo = createTempGitWorkspace(0, 'ALL_GREEN');
    fs.writeFileSync(path.join(passRepo, 'changed.ts'), 'export const x = 1;\n', 'utf8');
    const passOut = runHookCli(
      '../scripts/hooks/stop-gate.ts',
      JSON.stringify({terminationReason: 'NO_TOOL_CALL', workspacePaths: [passRepo]}),
    );
    assert.equal(passOut.status, 0);
    assert.deepEqual(JSON.parse(passOut.stdout), {decision: 'allow'});
  });
});
