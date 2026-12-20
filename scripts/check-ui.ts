import {spawn} from 'node:child_process';
import {once} from 'node:events';
import serve from '@fastify/static';
import {createConsole} from '../src/runtime/console/routes.ts';
import {minimize} from './ui-properties.ts';
import {replaySchema, type explore} from './ui-explorer.ts';
import type {Action} from './ui-browser.ts';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {z} from 'zod';

const {values} = parseArgs({
  options: {
    seed: {type: 'string'},
    steps: {type: 'string'},
    replay: {type: 'string'},
    space: {type: 'string'},
  },
});
const options = {
  seed: z.coerce
    .number()
    .int()
    .min(0)
    .max(0xffffffff)
    .parse(values.seed ?? Date.now() >>> 0),
  steps: z.coerce
    .number()
    .int()
    .min(1)
    .max(5000)
    .parse(values.steps ?? 100),
  replay: values.replay ? resolve(values.replay) : undefined,
  out: mkdtempSync(join(tmpdir(), 'chronomind-ui-')),
};
const name = values.space ?? 'ChronoMind UI ' + randomUUID();
const entry = new URL('./ui-explorer.ts', import.meta.url).href;

async function round(file: string, source: string) {
  const path = join(options.out, file + '.mjs');
  writeFileSync(path, 'const name=' + JSON.stringify(name) + ';\n' + source);
  const url = pathToFileURL(path).href.replaceAll("'", '%27');
  const cli = spawn('ego-browser', ['nodejs', '-e', "await import('" + url + "')"], {stdio: 'inherit'});
  const [status] = await once(cli, 'exit');
  if (status !== 0) throw Error('ego-browser exited with status ' + status);
}

console.log('UI properties', options);

let opened = false;
let attempt = 0;

// Run SQLite and pi-durable with the project's Node, not the browser CLI's embedded runtime.
// Every shrink attempt gets fresh storage and an origin of its own, with no .env or real models.
async function run(replay?: Action[]): ReturnType<typeof explore> {
  const app = createConsole({mode: 'dev', env: {}, diagnostics: true, log() {}});
  try {
    await app.register(serve, {root: resolve(import.meta.dirname, '../src/web/dist')});
    const url = await app.listen({host: '127.0.0.1', port: 0});
    const result = join(options.out, 'result.json');
    const start =
      values.space || opened
        ? "const existing=(await listTaskSpaces()).find(t=>(t.name===name||String(t.id)===name)&&t.ownership==='agent');if(!existing)throw Error('Expected active test space');const task=await useTaskSpace(existing.id);"
        : 'const task=await createTaskSpace(name);';
    const input = {url, seed: options.seed, steps: options.steps, replay};
    await round(
      'run-' + ++attempt,
      start +
        'const {explore}=await import(' +
        JSON.stringify(entry) +
        ');\n' +
        "const value=await explore(task.page('p1')," +
        JSON.stringify(input) +
        ');\n' +
        "const {writeFileSync}=await import('node:fs');writeFileSync(" +
        JSON.stringify(result) +
        ',JSON.stringify(value));',
    );
    opened = true;
    return JSON.parse(readFileSync(result, 'utf8'));
  } finally {
    await app.close();
  }
}

async function check() {
  const {seed, out, replay} = options;
  const save = (file: string, value: unknown) => writeFileSync(join(out, file), JSON.stringify(value, null, 2) + '\n');
  const original = replay ? replaySchema.parse(JSON.parse(readFileSync(replay, 'utf8'))) : undefined;
  const result = await run(original);
  const {trace, failure, missing} = result;
  const report = {
    seed,
    node: process.version,
    steps: trace.length,
    failure,
    missing,
    clicks: trace.reduce((n, a) => n + (a.op === 'click' ? (a.hits ?? 1) : 0), 0),
    bursts: trace.filter(a => a.hits || a.rapid).length,
    inputs: trace.filter(a => a.op === 'type').length,
    dialogOpens: trace.filter(a => ['新建日程', '编辑'].includes(a.target)).length,
    switches: trace.filter(a =>
      ['设置', '返回', '会话', '三日', '周', '日历', '新标签页', '分屏', '上一页', '下一页', '今天'].includes(a.target),
    ).length,
    probes: trace.filter(a => a.op === 'probe').length,
    targets: new Set(trace.map(a => a.target)).size,
    out,
  };
  save('trace.json', trace);
  save('report.json', report);
  console.log(JSON.stringify(report));
  if (missing) throw Error('Replay target unavailable: ' + missing);
  if (failure) {
    const reduced = await minimize(trace, failure, async candidate => (await run(candidate)).failure);
    save('minimal.json', reduced.steps);
    save('report.json', {...report, reduced});
    console.log(JSON.stringify({failure, ...reduced}));
    return false;
  }
  if (!original && !report.probes) throw Error('Agent liveness not exercised');
  return true;
}

const passed = await check();
if (!values.space) await round('finish', 'const task=await useTaskSpace(name);await task.finish({keep:[]});');
if (!passed) process.exitCode = 1;
