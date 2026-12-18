import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {SpanStatusCode} from '@opentelemetry/api';
import {loadEnv} from '../src/core/env.ts';
import {startChronoMindHost} from '../src/runtime/host.ts';

// Opt-in only. Use the host's registered providers, without history or remote tracing. The host registers no tools.
loadEnv();
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-real-'));
try {
  const host = await startChronoMindHost({mode: 'deepseek', data, port: 0}, {telemetryMode: 'memory'});
  try {
    const models = host.models.models;
    const ids = new Set([host.fastModel.modelId, host.strongModel.modelId]);
    for (const id of ids) {
      const model = models.getModel('deepseek', id);
      assert.ok(model);
      const before = host.counts.model;
      const reply = await models.completeSimple(model, {
        messages: [{role: 'user', content: 'Reply with just OK.', timestamp: Date.now()}],
      }, {maxTokens: 64, maxRetries: 0, signal: AbortSignal.timeout(30_000)});
      const calls = host.counts.model - before;
      console.log(JSON.stringify({model: id, calls, stopReason: reply.stopReason}));
      assert.equal(calls, 1);
      assert.equal(reply.stopReason, 'stop');
      assert.ok(reply.content.some(part => part.type === 'text' && part.text.trim() === 'OK'));
      const spans = host.telemetry.getFinishedSpans().filter(span => span.attributes['gen_ai.request.model'] === id);
      assert.equal(spans.length, 1);
      assert.equal(spans[0].status.code, SpanStatusCode.OK);
      assert.equal(spans[0].attributes['gen_ai.usage.output_tokens'], reply.usage.output);
      assert.ok(reply.usage.output > 0);
    }
    assert.deepEqual(host.counts, {model: ids.size});
  } finally {
    await host.close();
  }
} finally {
  fs.rmSync(data, {recursive: true, force: true});
}
