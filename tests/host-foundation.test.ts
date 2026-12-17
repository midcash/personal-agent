import assert from 'node:assert/strict';
import fs from 'node:fs';
import {once} from 'node:events';
import {createServer} from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {SpanStatusCode} from '@opentelemetry/api';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import type {ConversationId, Wake} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {describe, test, vi, onTestFinished} from 'vitest';
import {currentTimeMs} from '../src/core/calendar-time.ts';
import {
  CloudflareDoRuntimeAdapter,
  startChronoMindHost,
} from '../src/runtime/host.ts';
import {createFoundationAgentChange, createFoundationExtension, StudyAlarmTask} from '../src/control-plane/foundation-agent.ts';

function tempOptions() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-pr1-'));
  onTestFinished(() => fs.rmSync(data, {recursive: true, force: true}));
  return {mode: 'offline', data, port: 0} as const;
}

describe('ChronoMind pi-durable host foundation', () => {
  test('a failed first startup leaves the directory free for another mode', async () => {
    const options = tempOptions();
    await assert.rejects(startChronoMindHost({...options, mode: 'deepseek'}, {
      env: {DEEPSEEK_API_KEY: 'synthetic', DEEPSEEK_MODEL: 'missing-model'},
    }), /locked pi-ai catalog/);
    const host = await startChronoMindHost(options);
    try {
      assert.equal(host.store.getMeta('mode'), 'offline');
    } finally {
      await host.close();
    }
  });

  test('concurrent embedded hosts resolve DeepSeek auth independently from their own env', async () => {
    const open = (key: string) => startChronoMindHost({...tempOptions(), mode: 'deepseek'}, {
      env: {DEEPSEEK_API_KEY: key}, telemetryMode: 'noop',
    });
    const first = await open('synthetic-one');
    try {
      const second = await open('synthetic-two');
      try {
        for (const [host, expected] of [[first, 'synthetic-one'], [second, 'synthetic-two']] as const) {
          const models = host.models.models;
          const model = models.getModel('deepseek', host.fastModel.modelId);
          assert.ok(model);
          const auth = await models.getAuth(model);
          assert.ok(auth?.auth.apiKey === expected);
          assert.deepEqual(host.counts, {model: 0, tool: 0});
        }
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  });

  test('a guarded offline host leaves shared networking available to concurrent and later hosts', async () => {
    const originalFetch = globalThis.fetch;
    const originalConnect = net.Socket.prototype.connect;
    const requests: string[] = [];
    const receiver = createServer((req, res) => {
      requests.push(req.method + ' ' + req.url);
      req.resume();
      res.writeHead(200, {'content-type': 'application/json'}).end('{}');
    });
    receiver.listen(0, '127.0.0.1');
    await once(receiver, 'listening');
    try {
      const addr = receiver.address();
      assert.ok(addr && typeof addr === 'object');
      const url = `http://127.0.0.1:${addr.port}`;
      const exporter = {telemetryMode: 'auto', env: {OTEL_EXPORTER_OTLP_ENDPOINT: url}} as const;
      const guarded = await startChronoMindHost(tempOptions(), {...exporter, blockNetworkInOffline: true});
      try {
        assert.equal(guarded.telemetry.mode, 'noop');
        const conv = await guarded.harness.root(ctx, {agent: {model: guarded.fastModel}});
        await (await conv.submit({type: 'input', content: '/search local-only'}, ctx)).wait(ctx);
        const {messages} = await conv.context(ctx);
        assert.ok(messages.some(m => m.role === 'toolResult' && m.isError));
        assert.deepEqual(await (await fetch(url)).json(), {});
      } finally {
        await guarded.close();
      }
      assert.equal(globalThis.fetch, originalFetch);
      assert.equal(net.Socket.prototype.connect, originalConnect);
      const next = await startChronoMindHost(tempOptions(), exporter);
      next.telemetry.tracer.startSpan('after-offline').end();
      await next.close();
      assert.deepEqual(requests, ['GET /', 'POST /v1/traces']);
    } finally {
      await new Promise<void>(resolve => receiver.close(() => resolve()));
    }
  });

  test('failed offline initialization does not change process networking', async () => {
    const originalFetch = globalThis.fetch;
    const originalConnect = net.Socket.prototype.connect;
    const options = tempOptions();
    fs.mkdirSync(path.join(options.data, 'control-plane.sqlite'));
    await assert.rejects(startChronoMindHost(options, {blockNetworkInOffline: true}), /unable to open database file/);
    assert.equal(globalThis.fetch, originalFetch);
    assert.equal(net.Socket.prototype.connect, originalConnect);
  });

  test('actual conversation records one span per model stream and failed offline tool without copying content', async () => {
    const host = await startChronoMindHost(tempOptions(), {telemetryMode: 'memory'});
    try {
      const conv = await host.harness.root(ctx, {agent: {model: host.fastModel}});
      for (const content of ['hello', '/search private-query']) {
        const submission = await conv.submit({type: 'input', content}, ctx);
        assert.equal((await submission.wait(ctx)).status, 'done');
      }
      await conv.waitForIdle(ctx);
      assert.deepEqual(host.counts, {model: 3, tool: 1});
      const spans = host.telemetry.getFinishedSpans();
      assert.deepEqual(spans.map(span => span.attributes['gen_ai.operation.name']), ['chat', 'chat', 'execute_tool', 'chat']);
      for (const span of spans.filter(s => s.attributes['gen_ai.operation.name'] === 'chat')) {
        assert.equal(span.status.code, SpanStatusCode.OK);
        assert.equal(span.attributes['gen_ai.request.model'], 'faux-1');
        assert.equal(span.attributes['gen_ai.provider.name'], 'faux');
        assert.equal(typeof span.attributes['gen_ai.usage.input_tokens'], 'number');
        assert.equal(typeof span.attributes['gen_ai.usage.output_tokens'], 'number');
      }
      assert.equal(spans[2].attributes['gen_ai.tool.name'], 'web_search');
      assert.equal(spans[2].status.code, SpanStatusCode.ERROR);
      assert.doesNotMatch(JSON.stringify(spans.map(s => [s.name, s.attributes, s.status, s.events])), /private-query/);
    } finally {
      await host.close();
    }
  });

  test('failure opening the control DB releases the lock for immediate in-process restart', async () => {
    const options = tempOptions();
    const dbPath = path.join(options.data, 'control-plane.sqlite');
    fs.mkdirSync(dbPath);
    await assert.rejects(startChronoMindHost(options), /unable to open database file/);
    fs.rmdirSync(dbPath);
    fs.writeFileSync(dbPath, 'invalid SQLite fixture');
    await assert.rejects(startChronoMindHost(options), /not a database/);
    fs.unlinkSync(dbPath);
    const host = await startChronoMindHost(options);
    await host.close();
  });

  test('a failed startup with --now-file leaves the default clock unchanged', async () => {
    const before = Date.now();
    await assert.rejects(startChronoMindHost(
      {...tempOptions(), mode: 'deepseek', nowFile: '2000-01-01T00:00:00Z'}, {env: {}},
    ), /Missing DEEPSEEK_API_KEY/);
    assert.ok(currentTimeMs() >= before);
  });

  test('two hosts keep independent clocks in durable prompts and store writes', async () => {
    const before = Date.now();
    const first = await startChronoMindHost({...tempOptions(), nowFile: '2000-01-01T00:00:00.123Z'});
    function assertWriteTime(store: typeof first.store, key: string, expected: string) {
      assert.equal(store.beginIdempotency(key, 'external_write').acquired, true);
      assert.equal(store.getIdempotency(key)?.createdAt, expected);
    }
    try {
      const second = await startChronoMindHost({...tempOptions(), nowFile: '2030-01-01T00:00:00Z'});
      try {
        for (const [host, expected] of [
          [first, '2000-01-01T08:00:00.123+08:00'],
          [second, '2030-01-01T08:00:00.000+08:00'],
        ] as const) {
          assertWriteTime(host.store, 'clock-check', expected);
          const conv = await host.harness.root(ctx, {agent: {model: host.fastModel}});
          await (await conv.submit({type: 'input', content: 'hello'}, ctx)).wait(ctx);
          assert.ok(JSON.stringify((await conv.context(ctx)).messages).includes(expected));
        }
      } finally {
        await second.close();
      }
      assertWriteTime(first.store, 'after-close', '2000-01-01T08:00:00.123+08:00');
    } finally {
      await first.close();
    }
    assert.ok(currentTimeMs() >= before);
  });

  test('host delegates storage and sleep deadlines to an injected DO binding', async () => {
    const options = {...tempOptions(), nowFile: '2000-01-01T00:00:00Z'};
    const wakes: Wake[] = [];
    let closed = 0;
    const runtimeAdapter = new CloudflareDoRuntimeAdapter({
      openStorage: () => openNodeSqliteStorage(path.join(options.data, 'injected.sqlite')),
      onWake: (wake: Wake) => wakes.push(wake),
      close: async () => { closed++; },
    });
    const host = await startChronoMindHost(options, {runtimeAdapter});
    try {
      assert.ok(fs.existsSync(path.join(options.data, 'injected.sqlite')));
      assert.ok(!fs.existsSync(path.join(options.data, 'session.sqlite')));
      const conv = await host.harness.root(ctx);
      const until = Date.parse(options.nowFile) + 60_000;
      const taskId = await conv.commit(tx => tx.createTask(StudyAlarmTask, {
        taskKey: 'wake-test', conversationId: conv.id, until,
      }, {ownership: {kind: 'conversation'}}), ctx);
      host.harness.resume();
      await vi.waitFor(() => assert.ok(wakes.some(wake => !wake.active && wake.at === until)));
      await host.harness.abortTask(taskId, ctx);
      await host.harness.waitForTask(taskId, ctx);
      await vi.waitFor(() => {
        const last = wakes.at(-1);
        assert.ok(last && !last.active && last.at === undefined);
      });
    } finally {
      await host.close();
      await host.close();
    }
    assert.equal(closed, 1);
  });

  test('adapter startup or shutdown errors never strand the lock or skip cleanup', async () => {
    const options = tempOptions();
    let closed = 0;
    const runtimeAdapter = {
      kind: 'cloudflare-do' as const,
      openStorage: async () => { throw new Error('open failed'); },
      onWake: () => {},
      close: async () => { closed++; throw new Error('close failed'); },
    };
    await assert.rejects(async () => {
      const host = await startChronoMindHost(options, {runtimeAdapter});
      await host.close();
    }, /open failed/);
    assert.equal(closed, 1);
    const host = await startChronoMindHost(options, {runtimeAdapter: {
      ...runtimeAdapter, openStorage: () => openNodeSqliteStorage(path.join(options.data, 'injected.sqlite')),
    }});
    await assert.rejects(host.close(), /close failed/);
    assert.equal(closed, 2);
    await (await startChronoMindHost(options)).close();
  });

  test('enforces single-host exclusive SQLite lock, rejects mixed modes, and persists durable conversations across restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-host-'));
    try {
      const host1 = await startChronoMindHost(
        {mode: 'offline', data: dir, port: 0},
        {telemetryMode: 'memory'},
      );

      let convId: ConversationId;
      try {
        // Second host against the same data directory must fail immediately due to host.lock.sqlite.
        await assert.rejects(
          () => startChronoMindHost({mode: 'offline', data: dir, port: 0}, {telemetryMode: 'noop'}),
          /Store is already in use/,
        );

        const ext = createFoundationExtension(() => {}, {offline: true});
        const conv = await host1.harness.createConversation(
          {ownership: {kind: 'ownerless'}, agent: createFoundationAgentChange(host1.fastModel, ext)},
          ctx,
        );
        convId = conv.id;
        host1.store.setMeta('test_checkpoint', 'saved-before-restart');
      } finally {
        await host1.close();
      }

      // Mixing offline and deepseek in the same data directory must fail closed.
      await assert.rejects(
        () =>
          startChronoMindHost(
            {mode: 'deepseek', data: dir, port: 0},
            {env: {DEEPSEEK_API_KEY: 'sk-test'}, telemetryMode: 'noop'},
          ),
        /Cannot mix offline and real-model mode/,
      );

      // Reopening in offline mode restores durable conversation and control-plane metadata.
      const host2 = await startChronoMindHost(
        {mode: 'offline', data: dir, port: 0},
        {telemetryMode: 'noop'},
      );
      try {
        const reopened = await host2.harness.conversation(convId, ctx);
        assert.ok(reopened);
        assert.equal(host2.store.getMeta('test_checkpoint'), 'saved-before-restart');
      } finally {
        await host2.close();
      }
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('CloudflareDoRuntimeAdapter explicitly guards unattached cloud binding', async () => {
    const cf = new CloudflareDoRuntimeAdapter();
    assert.equal(cf.kind, 'cloudflare-do');
    await assert.rejects(() => cf.openStorage(), /Cloudflare Durable Object SQLite binding/);
  });
});
