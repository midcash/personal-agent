import assert from 'node:assert/strict';
import fs from 'node:fs';
import {once} from 'node:events';
import {createServer} from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {SpanStatusCode} from '@opentelemetry/api';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import type {ConversationId} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {describe, test, onTestFinished} from 'vitest';
import {currentTimeMs} from '../src/core/calendar-time.ts';
import {startChronoMindHost} from '../src/runtime/host.ts';
import {StudyAlarmTask} from '../src/control-plane/foundation-agent.ts';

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
          assert.deepEqual(host.counts, {model: 0});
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

  test('actual conversation records one span per model stream without copying content', async () => {
    const host = await startChronoMindHost(tempOptions(), {telemetryMode: 'memory'});
    try {
      const conv = await host.harness.root(ctx, {agent: {model: host.fastModel}});
      for (const content of ['hello', 'private-query']) {
        const submission = await conv.submit({type: 'input', content}, ctx);
        assert.equal((await submission.wait(ctx)).status, 'done');
      }
      await conv.waitForIdle(ctx);
      assert.deepEqual(host.counts, {model: 2});
      const spans = host.telemetry.getFinishedSpans();
      assert.deepEqual(spans.map(span => span.attributes['gen_ai.operation.name']), ['chat', 'chat']);
      for (const span of spans) {
        assert.equal(span.status.code, SpanStatusCode.OK);
        assert.equal(span.attributes['gen_ai.request.model'], 'faux-1');
        assert.equal(span.attributes['gen_ai.provider.name'], 'faux');
        assert.equal(typeof span.attributes['gen_ai.usage.input_tokens'], 'number');
        assert.equal(typeof span.attributes['gen_ai.usage.output_tokens'], 'number');
      }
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

  test('two hosts keep independent clocks in durable prompts and store timestamps', async () => {
    const before = Date.now();
    const first = await startChronoMindHost({...tempOptions(), nowFile: '2000-01-01T00:00:00.123Z'});
    // An empty soft memory is stamped with the store clock.
    const assertStoreTime = (store: typeof first.store, expected: string) =>
      assert.equal(store.getSoftStyleMemory().updatedAt, expected);
    try {
      const second = await startChronoMindHost({...tempOptions(), nowFile: '2030-01-01T00:00:00Z'});
      try {
        for (const [host, expected] of [
          [first, '2000-01-01T08:00:00.123+08:00'],
          [second, '2030-01-01T08:00:00.000+08:00'],
        ] as const) {
          assertStoreTime(host.store, expected);
          const conv = await host.harness.root(ctx, {agent: {model: host.fastModel}});
          await (await conv.submit({type: 'input', content: 'hello'}, ctx)).wait(ctx);
          assert.ok(JSON.stringify((await conv.context(ctx)).messages).includes(expected));
        }
      } finally {
        await second.close();
      }
      assertStoreTime(first.store, '2000-01-01T08:00:00.123+08:00');
    } finally {
      await first.close();
    }
    assert.ok(currentTimeMs() >= before);
  });

  test('host opens session storage through an injected runtime adapter and closes it once', async () => {
    const options = tempOptions();
    let closed = 0;
    const host = await startChronoMindHost(options, {runtimeAdapter: {
      openStorage: () => openNodeSqliteStorage(path.join(options.data, 'injected.sqlite')),
      close: async () => { closed++; },
    }});
    try {
      assert.ok(fs.existsSync(path.join(options.data, 'injected.sqlite')));
      assert.ok(!fs.existsSync(path.join(options.data, 'session.sqlite')));
    } finally {
      await host.close();
      await host.close();
    }
    assert.equal(closed, 1);
  });

  test('a due study alarm fires once, and an aborted pending alarm completes as aborted without firing', async () => {
    const options = {...tempOptions(), nowFile: '2000-01-01T00:00:00Z'};
    const host = await startChronoMindHost(options);
    try {
      const conv = await host.harness.root(ctx);
      const now = Date.parse(options.nowFile);
      const arm = (taskKey: string, until: number) => conv.commit(tx => tx.createTask(StudyAlarmTask, {
        taskKey, conversationId: conv.id, until,
      }, {ownership: {kind: 'conversation'}}), ctx);
      const due = await arm('due', now);
      const pending = await arm('pending', now + 3_600_000);
      host.harness.resume();
      assert.deepEqual((await host.harness.waitForTask(due, ctx)).state.outcome, {status: 'completed', result: 'alarm:due'});
      await host.harness.abortTask(pending, ctx);
      assert.deepEqual((await host.harness.waitForTask(pending, ctx)).state.outcome, {status: 'aborted'});
      const {items} = await conv.entries({}, 100, undefined, ctx);
      const fired = items.filter(entry => entry.kind === 'chronomind.alarm-fired');
      assert.deepEqual(fired.map(entry => (entry.data as {taskKey: string}).taskKey), ['due']);
    } finally {
      await host.close();
    }
  });

  test('adapter startup or shutdown errors never strand the lock or skip cleanup', async () => {
    const options = tempOptions();
    let closed = 0;
    const runtimeAdapter = {
      openStorage: async () => { throw new Error('open failed'); },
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

        const conv = await host1.harness.createConversation(
          {ownership: {kind: 'ownerless'}, agent: {model: host1.fastModel}},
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
});
