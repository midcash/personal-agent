import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, expect, onTestFinished, test} from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');
const DEPCRUISE = path.join(ROOT, 'node_modules', 'dependency-cruiser', 'bin', 'dependency-cruiser.mjs');

// A miniature of the channel and calendar layout checked by the real rules. The SDK is a local stub. Nothing is installed.
const PROJECT: Record<string, string> = {
  '.dependency-cruiser.mjs': fs.readFileSync(path.join(ROOT, '.dependency-cruiser.mjs'), 'utf8'),
  'tsconfig.json': JSON.stringify({compilerOptions: {module: 'nodenext', allowImportingTsExtensions: true, noEmit: true}}),
  'node_modules/@larksuiteoapi/node-sdk/package.json': JSON.stringify({name: '@larksuiteoapi/node-sdk', main: 'index.js'}),
  'node_modules/@larksuiteoapi/node-sdk/index.js': 'exports.Client = class {};\n',
  'src/core/planning-channel.ts': "export type PlanningReply = {kind: 'text'; text: string};\n",
  'src/control-plane/planning-session.ts':
    "import type {PlanningReply} from '../core/planning-channel.ts';\nexport const respond = (text: string): PlanningReply => ({kind: 'text', text});\n",
  'src/adapters/feishu.ts':
    "import {Client} from '@larksuiteoapi/node-sdk';\nimport type {PlanningReply} from '../core/planning-channel.ts';\n" +
    'export const send = (reply: PlanningReply) => [new Client(), reply];\n',
  'src/runtime/feishu-server.ts':
    "import {send} from '../adapters/feishu.ts';\nimport {respond} from '../control-plane/planning-session.ts';\nsend(respond('ok'));\n",
  'src/core/calendar-port.ts': 'export class CalendarError extends Error {}\nexport interface ReplanningCalendar {tasks(): string[]}\n',
  'src/adapters/local-calendar.ts':
    "import {CalendarError, type ReplanningCalendar} from '../core/calendar-port.ts';\n" +
    'export const agent: ReplanningCalendar = {tasks: () => { throw new CalendarError(); }};\n',
  'src/adapters/console-calendar.ts': "import {agent} from './local-calendar.ts';\nexport const calendar = {agent};\n",
  'src/control-plane/replanning-session.ts':
    "import {CalendarError, type ReplanningCalendar} from '../core/calendar-port.ts';\n" +
    'export const replan = (calendar: ReplanningCalendar) => calendar.tasks().length ? calendar : new CalendarError();\n',
  'src/runtime/console/sessions.ts':
    "import {respond} from '../../control-plane/planning-session.ts';\nimport {calendar} from '../../adapters/console-calendar.ts';\n" +
    "import {replan} from '../../control-plane/replanning-session.ts';\nrespond('ok');\nreplan(calendar.agent);\n",
};

function cruise(changes: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-deps-'));
  onTestFinished(() => fs.rmSync(dir, {recursive: true, force: true}));
  for (const [file, content] of Object.entries({...PROJECT, ...changes})) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true});
    fs.writeFileSync(path.join(dir, file), content);
  }
  // The same arguments as scripts/check.ts. Its default reporter sets the exit code.
  const result = spawnSync(process.execPath, [DEPCRUISE, '--config', '.dependency-cruiser.mjs', 'src'], {cwd: dir, encoding: 'utf8'});
  if (result.error) throw result.error;
  const violations = [...result.stdout.matchAll(/^\s*error (\S+): (\S+) → (\S+)$/gm)]
    .map(([, rule, from, to]) => [rule, from, to.replace(/^.*node_modules\//, '')]);
  return {status: result.status, violations};
}

describe('channel dependency rules (dependency-cruiser)', {timeout: 60_000}, () => {
  test('pass when only the Feishu entry wires the adapter and only the adapter imports the SDK', () => {
    expect(cruise()).toEqual({status: 0, violations: []});
  });

  test('block the control plane, Console, core and other adapters from reaching Feishu, type-only imports included', () => {
    const adapter = 'feishu-adapter-only-from-feishu-entry';
    const sdk = 'feishu-sdk-only-in-feishu-adapter';
    const {status, violations} = cruise({
      'src/control-plane/planning-session.ts': "import {send} from '../adapters/feishu.ts';\nexport const respond = send;\n",
      'src/runtime/console/sessions.ts': "import type {send} from '../../adapters/feishu.ts';\nexport type Send = typeof send;\n",
      'src/runtime/console/routes.ts': "import {Client} from '@larksuiteoapi/node-sdk';\nexport const client = new Client();\n",
      'src/core/ports.ts': "import type {Client} from '@larksuiteoapi/node-sdk';\nexport type Channel = Client;\n",
      'src/adapters/console-calendar.ts': "import {send} from './feishu.ts';\nexport const calendar = send;\n",
      'src/runtime/feishu-server.ts': "import {Client} from '@larksuiteoapi/node-sdk';\nimport {send} from '../adapters/feishu.ts';\nsend(new Client());\n",
    });
    expect(status).not.toBe(0);
    expect(violations).toEqual(expect.arrayContaining([
      [adapter, 'src/control-plane/planning-session.ts', 'src/adapters/feishu.ts'],
      [adapter, 'src/runtime/console/sessions.ts', 'src/adapters/feishu.ts'],
      [adapter, 'src/adapters/console-calendar.ts', 'src/adapters/feishu.ts'],
      [sdk, 'src/runtime/console/routes.ts', '@larksuiteoapi/node-sdk/index.js'],
      [sdk, 'src/core/ports.ts', '@larksuiteoapi/node-sdk/index.js'],
      [sdk, 'src/runtime/feishu-server.ts', '@larksuiteoapi/node-sdk/index.js'],
    ]));
    expect(violations).toHaveLength(6);
  });

  test('block the SDK even when the package cannot be resolved', () => {
    const {status, violations} = cruise({
      'node_modules/@larksuiteoapi/node-sdk/package.json': '{}',
      'node_modules/@larksuiteoapi/node-sdk/index.js': '',
      'src/runtime/console/routes.ts': "import {WSClient} from '@larksuiteoapi/node-sdk/missing';\nexport const ws = WSClient;\n",
    });
    expect(status).not.toBe(0);
    expect(violations).toContainEqual(['feishu-sdk-only-in-feishu-adapter', 'src/runtime/console/routes.ts', '@larksuiteoapi/node-sdk/missing']);
  });
});

describe('calendar dependency rules (dependency-cruiser)', {timeout: 60_000}, () => {
  test('block the control plane from reaching the calendar adapters, type-only imports included', () => {
    const rule = 'control-plane-no-calendar-adapter';
    const {status, violations} = cruise({
      'src/control-plane/replanning-session.ts':
        "import type {calendar} from '../adapters/console-calendar.ts';\nexport const replan = (c: typeof calendar) => c;\n",
      'src/control-plane/review.ts': "import {agent} from '../adapters/local-calendar.ts';\nexport const review = agent;\n",
    });
    expect(status).not.toBe(0);
    expect(violations).toEqual(expect.arrayContaining([
      [rule, 'src/control-plane/replanning-session.ts', 'src/adapters/console-calendar.ts'],
      [rule, 'src/control-plane/review.ts', 'src/adapters/local-calendar.ts'],
    ]));
    expect(violations).toHaveLength(2);
  });
});
