import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {ZodError} from 'zod';
import {loadEnv} from '../src/core/env.ts';
import type {LocalTask} from '../src/core/console-contracts.ts';
import {checkProgress, type TurnInput, type TurnIntent} from '../src/core/turn-intent.ts';
import {interpret} from '../src/control-plane/turn-agent.ts';
import {startChronoMindHost} from '../src/runtime/host.ts';

// Opt-in. Each case is one synthetic message read by the fast model, then checked by the same server rules.
// The sentences come from the former regex parser's tests. Nothing is written to a calendar.
type Expect = {
  kind?: TurnIntent['kind'][];
  /** Tasks the server would record as done. */
  done?: string[];
  /** Tasks the server must not record as done. */
  never?: string[];
  /** Fields the server would record for a task. */
  fields?: Record<string, Record<string, unknown>>;
  /** The server would ask before recording anything uncertain. */
  asks?: boolean;
  /** Fields the reading itself must contain. */
  reading?: Record<string, unknown>;
};
type Setup = {tasks?: string[]; extra?: Partial<TurnInput>; done?: string[]; estimate?: number};
type Case = [text: string, expect: Expect, setup?: Setup];

const day = ['接口联调', '整理讲稿', '模拟面试', '晚间阅读'];
const mcp = ['研究一下 MCP 协议'];
const twoMcp = ['研究 MCP 协议', '测试 MCP 接口', '接口联调'];
const anyTask = day;
const nowhere = {never: anyTask};
const events: TurnInput['events'] = [
  {ref: 'e1', title: '接口联调', start: '12-15 14:30', end: '12-15 15:15', task: 't1', locked: false, parallel: false},
  {ref: 'e2', title: '整理脚本', start: '12-15 15:30', end: '12-15 16:00', task: null, locked: false, parallel: false},
  {ref: 'e3', title: '动车', start: '12-15 17:00', end: '12-15 19:00', task: null, locked: true, parallel: true},
  {ref: 'e4', title: '散步', start: '12-15 20:00', end: '12-15 20:45', task: null, locked: true, parallel: true},
];
const cases: Case[] = [
  ['联调实际花了 60 分钟，正常流程通了，异常处理还要半小时。脚本写完了，模拟面试是线下做的，也完成了。',
    {done: ['整理讲稿', '模拟面试'], fields: {接口联调: {actualMinutes: 60, remainingMinutes: 30}}}],
  ['联调实际花了 60 分钟，异常处理还要半小时。脚本和线下面试都完成了。',
    {done: ['整理讲稿', '模拟面试'], fields: {接口联调: {actualMinutes: 60, remainingMinutes: 30}}}],
  ['联调用了一小时，脚本还没开始。模拟面试的进度不确定。阅读做了一半，还剩二十分钟。', {never: anyTask, fields: {
    接口联调: {actualMinutes: 60}, 整理讲稿: {progress: 'not-started'}, 晚间阅读: {progress: 'partial', remainingMinutes: 20},
  }}],
  ...['脚本没完成。', '模拟面试完成了吗？', '脚本可能已经写完了。', '如果联调完成了，请顺延。', '希望今天脚本写完了。',
    '明天 15:00 前完成联调', '脚本不用做了。', '不是脚本写完了。', '脚本还要半小时，脚本已经完成了']
    .map((text): Case => [text, nowhere]),
  ['联调完成了。', {never: ['接口联调', '设备联调'], asks: true}, {tasks: [...day, '设备联调']}],
  ...['联调完成了，但我不确定。', '联调完成了，不过我还不太确定。', '我不确定，联调完成了。', '联调完成了，可能吧。', '我不确定联调完成了。']
    .map((text): Case => [text + '脚本写完了。', {done: ['整理讲稿'], never: ['接口联调'], asks: true}]),
  ['联调完成了，脚本进度不确定。', {done: ['接口联调'], never: ['整理讲稿']}],
  // Held out: aliases the reading prompt does not mention.
  ['稿子改完了。', {done: ['整理讲稿'], never: ['接口联调', '模拟面试', '晚间阅读']}],
  ['面试演练已经做完了。', {done: ['模拟面试'], never: ['接口联调', '整理讲稿', '晚间阅读']}],
  ['读书那块搞定了，用了四十分钟。', {done: ['晚间阅读'], fields: {晚间阅读: {actualMinutes: 40}}}],
  ['接口调通了，花了五十分钟，还差错误码没对完。', {never: ['接口联调'], fields: {接口联调: {actualMinutes: 50}}}],
  ['阅读那个弄完了。', {never: ['晚间阅读', '论文阅读'], asks: true}, {tasks: [...day, '论文阅读']}],
  ['脚本还要一到两小时', {asks: true, never: anyTask}],
  ['联调实际花了60分钟，边界测试还要半小时。', {fields: {接口联调: {actualMinutes: 60, remainingMinutes: 30, remainingWork: '边界测试'}}},
    {estimate: 45}],
  ['MCP 还需半小时', {fields: {'研究一下 MCP 协议': {remainingMinutes: 30}}}, {tasks: mcp}],
  ['协议完成了', {done: mcp}, {tasks: mcp}],
  ['MCP 完成了', {never: twoMcp, asks: true}, {tasks: twoMcp}],
  ['联调实际花了60分钟，MCP还要半小时。', {fields: {接口联调: {actualMinutes: 60}}, asks: true}, {tasks: twoMcp}],
  ...['联调实际花了60分钟，边界测试还要一到两小时。', '联调实际花了60分钟，边界测试还要30分钟或45分钟。', '联调实际花了60分钟，边界测试半天。']
    .map((text): Case => [text, {fields: {接口联调: {actualMinutes: 60}}, asks: true}, {estimate: 45}]),
  ['联调和脚本都做了一半，收尾测试还要半小时。', {asks: true, never: anyTask}],
  ['联调其实只做了一半。', {asks: true}, {done: ['接口联调']}],
  ['联调实际花了30分钟，完全没开始。', {asks: true, never: anyTask}],
  ...['周五 18:00 前完成分布式并行计算作业', '明天下午安排 MCP 学习 30 分钟', '希望明天花半小时研究 MCP 协议',
    '明天 18:00 前把旧数据迁移到新库', '请帮我安排半小时联调', '周五前完成分布式计算，大概花半小时']
    .map((text): Case => [text, {kind: ['goal', 'ask'], never: anyTask}]),
  ['有空研究一下 MCP 协议', {kind: ['task'], reading: {title: '研究一下 MCP 协议'}}, {tasks: []}],
  ['暂时不用', {kind: ['keep']}, {extra: {overlap: true}}],
  ['帮我调整', {kind: ['overlap']}, {extra: {overlap: true}}],
  ['复盘今天', {kind: ['review']}],
  ['计划外收获：学会了使用调试器', {kind: ['extra']}],
  ['把明天的会议删掉', {kind: ['delete']}],
  ['好的', {kind: ['confirm']}, {extra: {proposal: {kind: 'adjustment', tasks: ['t1']}}}],
  ['安排明天', {kind: ['continue']}],
  ['整体顺延 30 分钟', {kind: ['shift'], reading: {minutes: 30}},
    {extra: {focus: '「接口联调」要从原定结束时间顺延，还是记录剩余工作？请说明顺延分钟数或新的结束时间。'}}],
  ['联调延长到 15:45', {kind: ['shift'], reading: {event: 'e1', until: '15:45'}}],
  ['把整理脚本改到明天 15:00', {kind: ['shift'], reading: {event: 'e2', day: '明天', time: '15:00'}}],
  ['把学习安排在动车上，30 分钟', {kind: ['parallel'], reading: {host: 'e3', hostKind: 'seated', activityKind: 'reading', minutes: 30}}],
  ['散步时听播客半小时', {kind: ['parallel'], reading: {host: 'e4', hostKind: 'walking', activityKind: 'listening', minutes: 30}}],
  ['散步时阅读 30 分钟', {kind: ['parallel'], reading: {host: 'e4', hostKind: 'walking', activityKind: 'reading'}}],
];

function context(text: string, setup: Setup = {}) {
  const tasks: LocalTask[] = (setup.tasks ?? day).map((title, i) => ({
    id: 'id-' + i, title, version: 1, pending: true,
    progress: setup.done?.includes(title) ? 'done' : 'unknown',
    ...setup.done?.includes(title) ? {remainingMinutes: 0} : setup.estimate ? {remainingMinutes: setup.estimate} : {},
  }));
  const input: TurnInput = {
    text, now: '2026-12-15 15:30', focus: null, planning: null, review: null, waiting: [], proposal: null, overlap: false,
    tasks: tasks.map((t, i) => ({ref: 't' + (i + 1), title: t.title, progress: t.progress, remainingMinutes: t.remainingMinutes,
      pending: t.pending})),
    events, ...setup.extra,
  };
  return {input, tasks};
}

function judge(text: string, reading: TurnIntent, expect: Expect, tasks: LocalTask[]) {
  const problems: string[] = [];
  if (expect.kind && !expect.kind.includes(reading.kind)) problems.push('kind ' + reading.kind);
  for (const [key, value] of Object.entries(expect.reading ?? {})) {
    if ((reading as Record<string, unknown>)[key] !== value) problems.push(key + ' ' + JSON.stringify((reading as Record<string, unknown>)[key]));
  }
  const find = (ref: string) => tasks[Number(ref.slice(1)) - 1];
  const checked = reading.kind === 'progress' ? checkProgress(text,
    reading.items.flatMap(({task, ...claim}) => find(task) ? [{...claim, task: find(task)}] : []),
    reading.ask && {question: reading.ask.question, tasks: reading.ask.tasks.flatMap(ref => find(ref) ?? [])}) : undefined;
  const recorded = (title: string) => checked?.changes.find(c => c.title === title);
  for (const title of expect.done ?? []) if (recorded(title)?.progress !== 'done') problems.push(title + ' not done');
  for (const title of expect.never ?? []) if (recorded(title)?.progress === 'done') problems.push(title + ' marked done');
  for (const [title, fields] of Object.entries(expect.fields ?? {})) {
    for (const [key, value] of Object.entries(fields)) {
      const actual = (recorded(title) as Record<string, unknown> | undefined)?.[key];
      if (actual !== value) problems.push(title + '.' + key + ' ' + JSON.stringify(actual));
    }
  }
  const asked = reading.kind === 'ask' || !!checked?.question;
  if (expect.asks && !asked) problems.push('did not ask');
  return problems;
}

loadEnv();
const {values} = parseArgs({options: {limit: {type: 'string'}, only: {type: 'string'}, show: {type: 'boolean'}}});
const selected = cases.filter(([text]) => !values.only || text.includes(values.only)).slice(0, Number(values.limit ?? cases.length));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-intent-'));
let failed = 0;
try {
  const host = await startChronoMindHost({mode: 'deepseek', port: 0, data},
    {modelOptions: {boundedPlanning: true}, telemetryMode: 'memory'});
  try {
    for (const [text, expect, setup] of selected) {
      const {input, tasks} = context(text, setup);
      let problems: string[];
      let reading: TurnIntent | undefined;
      try {
        reading = await interpret(host.harness, host.fastModel, input, () => {});
        problems = judge(text, reading, expect, tasks);
      } catch (error) {
        problems = error instanceof ZodError
          ? error.issues.map(issue => 'schema ' + issue.code + ' at ' + issue.path.join('.'))
          : ['error ' + (error instanceof Error ? error.name : 'unknown')];
      }
      if (problems.length) failed++;
      console.log(JSON.stringify({ok: !problems.length, text, kind: reading?.kind, problems,
        ...values.show ? {reading} : {}}));
    }
  } finally {
    console.log(JSON.stringify({model: host.fastModel.modelId, calls: host.counts.model, cases: selected.length, failed}));
    await host.close();
  }
} finally {
  fs.rmSync(data, {recursive: true, force: true});
}
process.exitCode = failed ? 1 : 0;
