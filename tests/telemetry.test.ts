import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer, type IncomingHttpHeaders} from 'node:http';
import {createAssistantMessageEventStream, fauxAssistantMessage} from '@earendil-works/pi-ai';
import {ROOT_CONTEXT, SpanStatusCode, trace} from '@opentelemetry/api';
import {describe, test} from 'vitest';
import {
  DEFAULT_LANGFUSE_OTLP_ENDPOINT,
  buildExternalTraceUrl,
  createTelemetry,
  resolveOtlpConfig,
  traceModelStream,
  withGenAiSpan,
} from '../src/adapters/telemetry.ts';

describe('OpenTelemetry GenAI & Langfuse/Phoenix adapter', () => {
  test('Console model requests use the explicit run parent without installing a global provider', async () => {
    const telemetry = createTelemetry({mode:'memory'});
    try {
      const run = telemetry.tracer.startSpan('console.text_message');
      const stream = traceModelStream(telemetry.tracer, {provider:'faux',id:'test'},
        createAssistantMessageEventStream, trace.setSpan(ROOT_CONTEXT,run));
      stream.end(fauxAssistantMessage('private reply'));
      await stream.result();
      run.end();
      const [child, parent] = telemetry.getFinishedSpans();
      assert.equal(child.parentSpanContext?.spanId,parent.spanContext().spanId);
      assert.equal(child.spanContext().traceId,parent.spanContext().traceId);
      assert.doesNotMatch(JSON.stringify(child.attributes),/private reply/);
    } finally {await telemetry.shutdown()}
  });

  test('manual spans propagate the original error without recording private exception data', async () => {
    const telemetry = createTelemetry({mode: 'memory'});
    try {
      const error = new Error('private prompt');
      error.name = 'private provider';
      const meta = {operationName: 'chat', system: 'test', model: 'test'};
      await assert.rejects(withGenAiSpan(telemetry.tracer, meta, async () => {
        throw error;
      }), thrown => thrown === error);
      const [span] = telemetry.getFinishedSpans();
      assert.equal(span.status.code, SpanStatusCode.ERROR);
      assert.doesNotMatch(JSON.stringify([span.attributes, span.status, span.events]), /private/);
      assert.equal(span.attributes['error.type'], 'operation_error');
    } finally {
      await telemetry.shutdown();
    }
  });

  test('official Langfuse Cloud origins select regional ingestion without treating custom roots as Langfuse', () => {
    const keys = {LANGFUSE_SECRET_KEY: 'test', LANGFUSE_PROJECT_ID: 'proj'};
    for (const region of ['', 'us.', 'jp.', 'hipaa.']) {
      const base = `https://${region}cloud.langfuse.com`;
      const env = {...keys, OTEL_EXPORTER_OTLP_ENDPOINT: base + '/'};
      const config = resolveOtlpConfig(env);
      assert.equal(config.backend, 'langfuse');
      assert.equal(config.endpoint, base + '/api/public/otel/v1/traces');
      assert.equal(buildExternalTraceUrl('trace', env), base + '/project/proj/traces/trace');
    }
    for (const endpoint of ['http://127.0.0.1:6006', 'https://collector.example.com', 'https://us.cloud.langfuse.com.example.com']) {
      const config = resolveOtlpConfig({...keys, OTEL_EXPORTER_OTLP_ENDPOINT: endpoint});
      assert.equal(config.backend, 'phoenix-or-custom');
      assert.equal(config.endpoint, endpoint + '/v1/traces');
      assert.deepEqual(config.headers, {});
    }
  });

  test('resolves the Langfuse Cloud v4 trace URL with a secret and project ID', () => {
    const cfg = resolveOtlpConfig({
      LANGFUSE_SECRET_KEY: 'sk-lf-test',
      LANGFUSE_PROJECT_ID: 'proj-123',
    });
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.backend, 'langfuse');
    assert.equal(cfg.endpoint, DEFAULT_LANGFUSE_OTLP_ENDPOINT + '/v1/traces');
    assert.equal(cfg.headers.Authorization, 'Bearer sk-lf-test');
    assert.equal(cfg.headers['langfuse-project-id'], 'proj-123');
    assert.equal(cfg.headers['x-langfuse-ingestion-version'], '4');

    const url = buildExternalTraceUrl('trace-abc', {LANGFUSE_PROJECT_ID: 'proj-123'});
    assert.equal(url, 'https://cloud.langfuse.com/project/proj-123/traces/trace-abc');
  });

  test('rejects partial Langfuse credentials only when exporting to Langfuse', () => {
    assert.equal(resolveOtlpConfig({}).enabled, false);
    assert.equal(resolveOtlpConfig({OTEL_EXPORTER_OTLP_ENDPOINT: DEFAULT_LANGFUSE_OTLP_ENDPOINT}).enabled, false);
    for (const env of [{LANGFUSE_SECRET_KEY: 'test'}, {LANGFUSE_PROJECT_ID: 'project'}]) {
      assert.throws(() => resolveOtlpConfig(env), /LANGFUSE_SECRET_KEY.*LANGFUSE_PROJECT_ID/);
      assert.equal(createTelemetry({mode: 'noop', env}).mode, 'noop');
    }
  });

  test('switching endpoints also switches trace links and never forwards Langfuse headers to a collector', () => {
    const env = {
      LANGFUSE_SECRET_KEY: 'test', LANGFUSE_PROJECT_ID: 'proj',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:6006/v1/traces/',
    };
    const config = resolveOtlpConfig(env);
    assert.equal(config.backend, 'phoenix-or-custom');
    assert.deepEqual(config.headers, {});
    assert.equal(buildExternalTraceUrl('trace', env), 'http://127.0.0.1:6006/traces/trace');
    env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://us.cloud.langfuse.com/api/public/otel/v1/traces';
    assert.equal(resolveOtlpConfig(env).endpoint, env.OTEL_EXPORTER_OTLP_ENDPOINT);
    assert.equal(buildExternalTraceUrl('trace', env), 'https://us.cloud.langfuse.com/project/proj/traces/trace');
    env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://collector.example.com/api/public/otel';
    assert.deepEqual(resolveOtlpConfig(env).headers, {});
  });

  test('model spans follow stream completion, preserve cache accounting and omit provider errors', async () => {
    const telemetry = createTelemetry({mode: 'memory'});
    const model = {provider: 'faux', id: 'faux-1'};
    try {
      const source = createAssistantMessageEventStream();
      const stream = traceModelStream(telemetry.tracer, model, () => source);
      assert.equal(stream, source);
      assert.equal(telemetry.getFinishedSpans().length, 0);
      const response = fauxAssistantMessage('', {stopReason: 'error', errorMessage: 'private error'});
      Object.assign(response.usage, {input: 10, cacheRead: 6, cacheWrite: 4});
      source.end(response);
      assert.equal(await stream.result(), response);
      assert.throws(() => traceModelStream(telemetry.tracer, model, () => {
        throw new Error('private error');
      }), /private error/);
      const spans = telemetry.getFinishedSpans();
      assert.equal(spans.length, 2);
      assert.equal(spans[0].attributes['gen_ai.usage.input_tokens'], 20);
      assert.equal(spans[0].attributes['chronomind.cache_hit_ratio'], 0.3);
      for (const span of spans) {
        assert.equal(span.status.code, SpanStatusCode.ERROR);
        assert.doesNotMatch(JSON.stringify([span.attributes, span.status, span.events]), /private error/);
      }
    } finally {
      await telemetry.shutdown();
    }
  });

  test('real OTLP HTTP exporter posts to trace paths exactly once and isolates backend headers', async () => {
    const requests: {method?: string; url?: string; headers: IncomingHttpHeaders; body: string}[] = [];
    const receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        requests.push({method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString()});
        res.writeHead(200, {'content-type': 'application/json'}).end('{}');
      });
    });
    receiver.listen(0, '127.0.0.1');
    await once(receiver, 'listening');
    try {
      const addr = receiver.address();
      assert.ok(addr && typeof addr === 'object');
      for (const path of ['/api/public/otel', '/v1/traces', '/collector/']) {
        const env = {
          OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${addr.port}${path}`,
          LANGFUSE_SECRET_KEY: 'test', LANGFUSE_PROJECT_ID: 'proj',
        };
        const telemetry = createTelemetry({env});
        telemetry.tracer.startSpan('test-export').end();
        await telemetry.shutdown();
      }
      assert.deepEqual(requests.map(r => r.url), ['/api/public/otel/v1/traces', '/v1/traces', '/collector/v1/traces']);
      for (const request of requests) {
        assert.equal(request.method, 'POST');
        assert.match(request.body, /test-export/);
      }
      assert.equal(requests[0].headers.authorization, 'Bearer test');
      assert.equal(requests[0].headers['langfuse-project-id'], 'proj');
      assert.equal(requests[0].headers['x-langfuse-ingestion-version'], '4');
      for (const {headers} of requests.slice(1)) {
        assert.equal(headers.authorization, undefined);
        assert.equal(headers['langfuse-project-id'], undefined);
        assert.equal(headers['x-langfuse-ingestion-version'], undefined);
      }
    } finally {
      await new Promise<void>(resolve => receiver.close(() => resolve()));
    }
  });

  test('supports custom OTLP endpoint (such as local Arize Phoenix) without Langfuse credentials', () => {
    const cfg = resolveOtlpConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:6006/v1/traces',
    });
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.backend, 'phoenix-or-custom');
    assert.equal(cfg.endpoint, 'http://127.0.0.1:6006/v1/traces');
    assert.deepEqual(cfg.headers, {});

    const url = buildExternalTraceUrl('trace-xyz', {
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:6006/v1/traces',
    });
    assert.equal(url, 'http://127.0.0.1:6006/traces/trace-xyz');
  });

  test('captures standard gen_ai.* semantic span attributes in memory mode', async () => {
    const telemetry = createTelemetry({mode: 'memory'});
    try {
      const {result, traceId} = await withGenAiSpan(
        telemetry.tracer,
        {
          operationName: 'chat',
          system: 'deepseek',
          model: 'deepseek-v4-pro',
          taskId: 'task-42',
          stage: 'PLANNING',
        },
        async span => {
          span.setAttribute('gen_ai.usage.input_tokens', 320);
          span.setAttribute('gen_ai.usage.output_tokens', 110);
          return 'ok';
        },
      );
      assert.equal(result, 'ok');
      assert.ok(traceId.length > 0);

      const spans = telemetry.getFinishedSpans();
      assert.equal(spans.length, 1);
      assert.equal(spans[0]?.attributes['gen_ai.system'], 'deepseek');
      assert.equal(spans[0]?.attributes['gen_ai.request.model'], 'deepseek-v4-pro');
      assert.equal(spans[0]?.attributes['chronomind.task_id'], 'task-42');
      assert.equal(spans[0]?.attributes['chronomind.stage'], 'PLANNING');
      assert.equal(spans[0]?.attributes['gen_ai.usage.input_tokens'], 320);
    } finally {
      await telemetry.shutdown();
    }
  });
});
