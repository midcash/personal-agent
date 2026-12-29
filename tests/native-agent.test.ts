import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {fauxAssistantMessage, fauxToolCall, type FauxResponseFactory} from '@earendil-works/pi-ai/providers/faux';
import {onTestFinished, test, vi} from 'vitest';
import type {AgentCalendarPorts} from '../src/core/calendar.ts';
import {bindCalendarActions} from '../src/control-plane/calendar-write.ts';
import {runAgent} from '../src/control-plane/native-agent.ts';
import {createPlanningSession} from '../src/control-plane/planning-session.ts';
import {planningFixture} from '../src/adapters/console-model.ts';
import {openLocalCalendar} from '../src/adapters/local-calendar.ts';
import {StudyAlarmTask} from '../src/control-plane/foundation-agent.ts';
import {startChronoMindHost} from '../src/runtime/host.ts';

function fixture(offlineResponse: FauxResponseFactory) {
  const data = mkdtempSync(join(tmpdir(), 'chronomind-tools-'));
  onTestFinished(() => rmSync(data, {recursive: true, force: true}));
  return () =>
    startChronoMindHost(
      {mode: 'offline', data, port: 0},
      {
        modelOptions: {offlineResponse, boundedPlanning: true},
      },
    );
}

function planningSession(host: Awaited<ReturnType<typeof startChronoMindHost>>, ports: AgentCalendarPorts) {
  return createPlanningSession({
    store: host.store, calendar: ports.reader, createActions: bindCalendarActions(ports), now: host.now, onReplay() {},
  });
}

const call = (name: string, args = {}) => fauxAssistantMessage(fauxToolCall(name, args), {stopReason: 'toolUse'});
const turn = (host: Awaited<ReturnType<typeof startChronoMindHost>>) => ({
  agentRuntime: host.agentRuntime,
  harness: host.harness,
  model: host.fastModel,
  context: '当前无草案',
  text: '明天什么时候有空？',
  onConversationId() {},
  onUsage() {},
  execute: () => ({}),
});

test('native tools run through the provider and conversation context survives host restart', async () => {
  const requests: Parameters<FauxResponseFactory>[0][] = [];
  const open = fixture(request => {
    requests.push(request);
    if (requests.length === 1) return call('get_time', {offsetDays: 1});
    return fauxAssistantMessage(requests.length === 2 ? '哪个时间段？' : '继续上次对话');
  });
  const calls: unknown[] = [],
    usage: unknown[] = [];
  let conversationId: string | undefined;
  const host = await open();
  try {
    const reply = await runAgent({
      ...turn(host),
      onConversationId: id => {
        conversationId = id;
      },
      onUsage: value => usage.push(value),
      execute(name, args) {
        calls.push({name, args});
        return {date: '2027-01-22'};
      },
    });
    assert.equal(reply, '哪个时间段？');
    assert.ok(conversationId);
    assert.deepEqual(calls, [{name: 'get_time', args: {offsetDays: 1}}]);
    assert.equal(usage.length, 2);
    const offered = requests[0].messages.flatMap(m => (m.role === 'system' ? (m.toolsAdded ?? []) : []));
    assert.deepEqual(offered.map(t => t.name).sort(), [
      'get_time',
      'get_user_profile',
      'list_events',
      'submit_calendar_proposal',
    ]);
    assert.ok(JSON.stringify(requests[1].messages.findLast(m => m.role === 'toolResult')).includes('2027-01-22'));
  } finally {
    await host.close();
  }
  const second = await open();
  try {
    const reply = await runAgent({
      ...turn(second),
      text: '下午',
      context: '最新状态：已确认',
      conversationId,
      onConversationId: () => assert.fail('should not create another conversation'),
    });
    assert.equal(reply, '继续上次对话');
    const messages = requests[2].messages;
    assert.deepEqual(
      messages.filter(m => m.role === 'user').map(m => m.content),
      [turn(host).text, '下午'],
    );
    assert.ok(JSON.stringify(messages).includes('最新状态：已确认'));
    assert.ok(JSON.stringify(messages).includes('哪个时间段？'));
  } finally {
    await second.close();
  }
});

test('native agent returns tool rejection to the model and validates forbidden arguments before dispatch', async () => {
  const requests: Parameters<FauxResponseFactory>[0][] = [];
  const open = fixture(request => {
    requests.push(request);
    if (requests.length === 1) return call('get_user_profile', {approvalId: 'forged'});
    if (requests.length === 2) return call('submit_calendar_proposal', {suspend: true});
    return fauxAssistantMessage('请说明要调整哪一项。');
  });
  const names: string[] = [];
  const host = await open();
  try {
    const reply = await runAgent({
      ...turn(host),
      execute(name) {
        names.push(name);
        throw new Error('当前没有待确认草案');
      },
    });
    assert.equal(reply, '请说明要调整哪一项。');
    assert.deepEqual(names, ['submit_calendar_proposal']);
    assert.ok(
      JSON.stringify(requests[2].messages.findLast(m => m.role === 'toolResult')).includes('当前没有待确认草案'),
    );
  } finally {
    await host.close();
  }
});

test('a runaway native tool loop stops at eight model requests and leaves the session usable', async () => {
  const open = fixture((_request, _options, state) =>
    state.callCount <= 10 ? call('get_time') : fauxAssistantMessage('正常'),
  );
  const host = await open();
  try {
    let conversationId: string | undefined;
    await assert.rejects(
      runAgent({
        ...turn(host),
        onConversationId: id => {
          conversationId = id;
        },
      }),
    );
    assert.equal(host.counts.model, 8);
    assert.equal(await runAgent({...turn(host), conversationId}), '正常');
    assert.equal(host.counts.model, 11);
  } finally {
    await host.close();
  }
});

test('the host admits only one native turn, including during conversation initialization', async () => {
  const host = await fixture(() => fauxAssistantMessage('已收到'))();
  try {
    const first = runAgent(turn(host));
    const second = runAgent({...turn(host), text: '另一个输入'});
    const results = await Promise.allSettled([first, second]);
    assert.deepEqual(
      results.map(result => result.status),
      ['fulfilled', 'rejected'],
    );
    assert.equal(host.counts.model, 1);
  } finally {
    await host.close();
  }
});

test('starting a calendar turn preserves unrelated durable alarm tasks', async () => {
  const host = await fixture(() => fauxAssistantMessage('已收到'))();
  try {
    const conversation = await host.harness.root(ctx);
    const id = await conversation.commit(
      tx =>
        tx.createTask(
          StudyAlarmTask,
          {
            taskKey: 'not-a-tool',
            conversationId: conversation.id,
            until: host.now() + 3_600_000,
          },
          {ownership: {kind: 'conversation'}},
        ),
      ctx,
    );
    await runAgent(turn(host));
    assert.notEqual((await host.harness.getTask(id, ctx))?.state.status, 'terminal');
    await host.harness.abortTask(id, ctx);
  } finally {
    await host.close();
  }
});

test('a rejected global budget never invokes or counts the provider', async () => {
  const data = mkdtempSync(join(tmpdir(), 'chronomind-quota-'));
  onTestFinished(() => rmSync(data, {recursive: true, force: true}));
  const host = await startChronoMindHost(
    {mode: 'offline', data, port: 0},
    {
      modelOptions: {
        beforeModelCall() {
          throw new Error('limit');
        },
      },
    },
  );
  try {
    await assert.rejects(runAgent(turn(host)));
    assert.equal(host.counts.model, 0);
  } finally {
    await host.close();
  }
});

test('usage observer failures are contained and redacted without masking provider errors', async () => {
  const host = await fixture((_request, _options, state) =>
    state.callCount === 3
      ? fauxAssistantMessage('', {stopReason: 'error', errorMessage: 'provider failed'})
      : fauxAssistantMessage('已收到'),
  )();
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const fail = () => {
      throw new Error('private observer data');
    };
    assert.equal(await runAgent({...turn(host), onUsage: fail}), '已收到');
    assert.equal(await runAgent({...turn(host), onUsage: async () => fail()}), '已收到');
    await assert.rejects(runAgent(turn(host)), /模型回合未完成/);
    assert.equal(host.counts.model, 3);
    assert.equal(warnings.mock.calls.length, 2);
    assert.ok(!JSON.stringify(warnings.mock.calls).includes('private observer data'));
  } finally {
    warnings.mockRestore();
    await host.close();
  }
});

test('bounded DeepSeek requests offer native tools without JSON mode and never retry provider rejection', async () => {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
    });
    req.on('end', () => {
      bodies.push(body);
      res.writeHead(400, {'content-type': 'application/json'}).end('{"error":{"message":"fixture"}}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const data = mkdtempSync(join(tmpdir(), 'chronomind-provider-'));
  onTestFinished(() => rmSync(data, {recursive: true, force: true}));
  const host = await startChronoMindHost(
    {mode: 'deepseek', data, port: 0},
    {
      modelOptions: {boundedPlanning: true},
      telemetryMode: 'noop',
      env: {DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + addr.port},
    },
  );
  try {
    await assert.rejects(runAgent(turn(host)));
    assert.equal(host.counts.model, 1);
    assert.equal(bodies.length, 1);
    const payload = JSON.parse(bodies[0]);
    assert.equal(payload.response_format, undefined);
    assert.equal(payload.tools.length, 4);
    assert.equal(payload.max_tokens, 2048);
  } finally {
    await host.close();
  }
});

test.each([true, false])(
  'E08 revisions recheck new intervals with or without a model lookup (lookup=%s)',
  async lookup => {
    const at = (time: string) => '2098-12-15T' + time + ':00+08:00';
    const read = () => call('list_events', {start: at('14:00'), end: at('17:00')});
    const propose = (start: string, end: string) =>
      call('submit_calendar_proposal', {
        summary: '阅读',
        changes: [{kind: 'create', title: '阅读', start: at(start), end: at(end)}],
      });
    const steps = [
      read(),
      propose('14:00', '15:00'),
      fauxAssistantMessage('待确认'),
      ...(lookup ? [read()] : []),
      propose('15:00', '16:00'),
      fauxAssistantMessage('请换一个时间'),
      ...(lookup ? [read()] : []),
      propose('16:00', '17:00'),
      fauxAssistantMessage('已修订'),
    ];
    const results: boolean[] = [];
    const host = await fixture(request => {
      const start = request.messages.findLastIndex(m => m.role === 'user') + 1;
      const last = request.messages.slice(start).findLast(m => m.role === 'toolResult');
      if (last?.toolName === 'submit_calendar_proposal') results.push(Boolean(last.isError));
      return steps.shift() ?? fauxAssistantMessage('未预期的请求');
    })();
    const calendar = openLocalCalendar(':memory:');
    try {
      const ports = calendar.asAgentPorts();
      const reads = vi.spyOn(ports.reader, 'listEvents');
      const session = planningSession(host, ports);
      const runtime = {...host, model: host.fastModel};
      await session.receive('安排阅读', 'first', runtime);
      const meeting = calendar.createUserEvent({
        title: '临时会议',
        locked: true,
        start: at('15:00'),
        end: at('16:00'),
      }).event;
      await session.receive('推迟一小时', 'second', runtime);
      assert.equal(host.store.latestPlan()?.status, 'suspended');
      assert.equal(host.store.listPlans().length, 1);
      const revision = await session.receive('那就改到16点', 'third', runtime);
      assert.equal(revision?.text, '已修订');
      assert.deepEqual(results, [false, true, false]);
      assert.deepEqual(
        host.store.listPlans().map(p => [p.version, p.status]),
        [
          [1, 'invalid'],
          [2, 'offered'],
        ],
      );
      assert.equal(host.store.latestPlan()?.changes[0].start, at('16:00'));
      assert.deepEqual(calendar.listEvents(), [meeting]);
      assert(reads.mock.calls.some(([w]) => w.startIso === at('15:00') && w.endIso === at('16:00')));
      assert(reads.mock.calls.some(([w]) => w.startIso === at('16:00') && w.endIso === at('17:00')));
      const trace = host.store.readReplay();
      assert.deepEqual(
        trace.filter(e => e.operation === 'calendar-check').map(e => e.version),
        [1, 2],
      );
      assert.equal(trace.filter(e => e.operation === 'tool' && e.outcome === 'list_events').length, lookup ? 3 : 1);
    } finally {
      calendar.close();
      await host.close();
    }
  },
);

const tomorrowAt = (time: string) => '2098-12-15T' + time + ':00+08:00';

test('native offer and suspend refresh calendar_state on the very next model request', async () => {
  const steps = [
    call('submit_calendar_proposal', {
      summary: '安排散步',
      changes: [{kind: 'create', title: '散步', start: tomorrowAt('16:00'), end: tomorrowAt('17:00')}],
    }),
    fauxAssistantMessage('待确认'),
    call('submit_calendar_proposal', {suspend: true}),
    fauxAssistantMessage('已暂停'),
  ];
  const requests: Parameters<FauxResponseFactory>[0][] = [];
  const host = await fixture(request => {
    requests.push(request);
    return steps.shift() ?? fauxAssistantMessage('意外请求');
  })();
  const calendar = openLocalCalendar(':memory:');
  try {
    const session = planningSession(host, calendar.asAgentPorts());
    const runtime = {...host, model: host.fastModel};
    await session.receive('安排散步', 'offer', runtime);
    await session.receive('算了', 'suspend', runtime);
    assert.equal(requests.length, 4);
    const result = requests[3].messages.findLast(m => m.role === 'toolResult');
    assert.equal(result?.toolName, 'submit_calendar_proposal');
    const block = result.content[0];
    assert.equal(block.type, 'text');
    const receipt = JSON.parse(block.text);
    assert.equal(receipt.suspended, true);
    assert.equal(receipt.version, 1);
    assert.equal(receipt.summary, '安排散步');
    assert.equal(receipt.pendingProposal, null);
    function afterTool({messages}: Parameters<FauxResponseFactory>[0]) {
      const next = messages.slice(messages.findLastIndex(m => m.role === 'toolResult') + 1);
      const section = next.findLast(m => m.role === 'system')?.sections?.calendar_state;
      assert.ok(section);
      return JSON.parse(section.slice('<calendar_state>'.length, -'</calendar_state>'.length));
    }
    const paused = afterTool(requests[3]);
    assert.equal(paused.pendingProposal, null);
    assert.equal(paused.latest.status, 'suspended');
    assert.equal(afterTool(requests[1]).pendingProposal.status, 'offered');
  } finally {
    calendar.close();
    await host.close();
  }
});

test('offline examples unwrap only one valid sync header', async () => {
  const host = await fixture(planningFixture)();
  try {
    const ask = (text: string) => runAgent({...turn(host), text});
    const header = '[系统状态同步] {"updates":[]}\n[用户消息]\n';
    const example = '准备私有演示';
    assert.match(await ask(header + example), /请补充/);
    assert.match(await ask(header + header + example), /Mock 仅支持/);
    for (const raw of ['invalid', '{}', '{"updates":1}', '{\n"updates":[]}']) {
      assert.match(await ask('[系统状态同步] ' + raw + '\n[用户消息]\n' + example), /Mock 仅支持/);
    }
  } finally {
    await host.close();
  }
});

test.each([false, true])(
  'a failed follow-up preserves the prior decision state (revision started=%s)',
  async revision => {
    const steps = [
      call('submit_calendar_proposal', {
        summary: '阅读',
        changes: [{kind: 'create', title: '阅读', start: tomorrowAt('14:00'), end: tomorrowAt('15:00')}],
      }),
      fauxAssistantMessage('待确认'),
      ...(revision ? [call('submit_calendar_proposal', {suspend: true})] : []),
      fauxAssistantMessage('', {stopReason: 'error', errorMessage: '429'}),
    ];
    const host = await fixture(() => steps.shift() ?? fauxAssistantMessage('意外的重试'))();
    const calendar = openLocalCalendar(':memory:');
    try {
      const session = planningSession(host, calendar.asAgentPorts());
      const runtime = {...host, model: host.fastModel};
      await session.receive('安排阅读', 'first', runtime);
      const original = host.store.latestPlan()!;
      assert.equal(original.status, 'offered');
      await session.receive(revision ? '我想改一下' : '为什么选这个时间？', 'follow-up', runtime);
      assert.equal(host.store.readReplay().at(-1)?.outcome, 'turn-failed');
      assert.deepEqual(host.store.latestPlan(), {...original, status: revision ? 'suspended' : 'offered'});
      assert.deepEqual(calendar.listEvents(), []);
      const requests = host.counts.model;
      await session.receive({action: 'confirm', proposalId: original.id, version: original.version}, 'button');
      assert.equal(host.counts.model, requests);
      assert.equal(host.store.latestPlan()?.status, revision ? 'suspended' : 'done');
      assert.equal(calendar.listEvents().length, revision ? 0 : 1);
    } finally {
      calendar.close();
      await host.close();
    }
  },
);

test('tool feedback preserves correctable errors but hides internal store failures from the model', async () => {
  const op = {kind: 'create', title: '阅读', start: tomorrowAt('14:00'), end: tomorrowAt('15:00')};
  const submit = (args: object) => call('submit_calendar_proposal', {summary: '阅读', changes: [op], ...args});
  const steps = [submit({taskCount: 2}), submit({}), submit({}), fauxAssistantMessage('稍后重试')];
  const errors: string[] = [];
  const host = await fixture(req => {
    const block = req.messages.findLast(m => m.role === 'toolResult')?.content[0];
    if (block?.type === 'text') errors.push(JSON.parse(block.text).error);
    return steps.shift() ?? fauxAssistantMessage('意外重试');
  })();
  const calendar = openLocalCalendar(':memory:');
  try {
    const ports = calendar.asAgentPorts();
    const meeting = calendar.createUserEvent({...op, locked: true}).event;
    vi.spyOn(ports.reader, 'listEvents').mockReturnValueOnce([meeting]).mockReturnValueOnce([]);
    vi.spyOn(host.store, 'savePlan').mockImplementationOnce(() => { throw new Error('Stale proposal'); });
    const session = planningSession(host, ports);
    await session.receive('安排阅读', 'first', {...host, model: host.fastModel});
    assert.match(errors[0], /数量/);
    assert.match(errors[1], /冲突/);
    assert.equal(errors[2], '工具暂时不可用。');
    assert.equal(host.store.latestPlan(), undefined);
    assert.deepEqual(calendar.listEvents(), [meeting]);
  } finally {
    calendar.close();
    await host.close();
  }
});

test('list_events returns notes only when requested and omits empty notes', async () => {
  const window = {start: tomorrowAt('14:00'), end: tomorrowAt('16:00')};
  const calls: Parameters<FauxResponseFactory>[0][] = [];
  const host = await fixture(request => {
    calls.push(request);
    if (calls.length === 1) return call('list_events', window);
    if (calls.length === 2) return call('list_events', {...window, includeDescriptions: true});
    return fauxAssistantMessage('已查看备注');
  })();
  const calendar = openLocalCalendar(':memory:');
  try {
    calendar.createUserEvent({title: '阅读', start: window.start, end: tomorrowAt('15:00'), description: '原备注'});
    calendar.createUserEvent({title: '回顾', start: tomorrowAt('15:00'), end: window.end});
    const session = planningSession(host, calendar.asAgentPorts());
    await session.receive('查询并查看阅读的备注', 'notes', {...host, model: host.fastModel});
    const results = calls[2].messages.filter(m => m.role === 'toolResult');
    assert.equal(results.length, 2);
    assert(!JSON.stringify(results[0]).includes('原备注'));
    const block = results[1].content[0];
    assert(block.type === 'text');
    const items = JSON.parse(block.text);
    assert.equal(items[0]?.description, '原备注');
    assert(!Object.hasOwn(items[1], 'description'));
    assert(!JSON.stringify(host.store.readReplay()).includes('原备注'));
  } finally {
    calendar.close();
    await host.close();
  }
});

test('a bounded Console host cannot start unowned model work between turns', async () => {
  const host = await fixture(() => fauxAssistantMessage('模拟响应'))();
  try {
    const conversation = await host.harness.root(ctx, {agent: {model: host.fastModel}});
    const orphan = await conversation.submit({type: 'input', content: '未授权的后台请求'}, ctx);
    await orphan.wait(ctx);
    assert.equal(host.counts.model, 0);
    assert.equal(await runAgent(turn(host)), '模拟响应');
    assert.equal(host.counts.model, 1);
  } finally {
    await host.close();
  }
});

test.each([2, 17])('timed-out generation drains successor tasks up to its safety bound (chain=%s)', async length => {
  const host = await fixture(() => fauxAssistantMessage('不应发请求'))();
  const canceled: number[] = [];
  let running: number | undefined;
  // Model a handoff between reading LiveDoc and completing waitForTask. The submission never completes.
  const harness = {
    root: async () => ({
      id: 'root',
      configure: async () => {},
      submit: async () => {
        running = 1;
        return {wait: () => new Promise<never>(() => {})};
      },
    }),
    snapshot: async () => (running === undefined ? {} : {run: {taskId: running}}),
    abortTask: async (id: number) => {
      canceled.push(id);
    },
    waitForTask: async (id: number) => {
      running = id < length ? id + 1 : undefined;
    },
  } as unknown as typeof host.harness;
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
  try {
    const timeout = runAgent({...turn(host), harness});
    await Promise.all([assert.rejects(timeout, length > 16 ? /未停止/ : /超时/), vi.advanceTimersByTimeAsync(120000)]);
    assert.deepEqual(
      canceled,
      Array.from({length: Math.min(16, length)}, (_, i) => i + 1),
    );
    assert.equal(running, length > 16 ? 17 : undefined);
    assert.equal(host.counts.model, 0);
  } finally {
    vi.useRealTimers();
    await host.close();
  }
});
