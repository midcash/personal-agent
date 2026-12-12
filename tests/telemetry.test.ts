import assert from 'node:assert/strict';
import {describe, test} from 'vitest';
import {
  DEFAULT_LANGFUSE_OTLP_ENDPOINT,
  buildExternalTraceUrl,
  createTelemetry,
  resolveOtlpConfig,
  withGenAiSpan,
} from '../src/adapters/telemetry.ts';

describe('OpenTelemetry GenAI & Langfuse/Phoenix adapter', () => {
  test('resolves Langfuse Cloud v4 OTLP config when LANGFUSE_SECRET_KEY is set', () => {
    const cfg = resolveOtlpConfig({
      LANGFUSE_SECRET_KEY: 'sk-lf-test',
      LANGFUSE_PROJECT_ID: 'proj-123',
    });
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.backend, 'langfuse');
    assert.equal(cfg.endpoint, DEFAULT_LANGFUSE_OTLP_ENDPOINT);
    assert.equal(cfg.headers.Authorization, 'Bearer sk-lf-test');
    assert.equal(cfg.headers['langfuse-project-id'], 'proj-123');
    assert.equal(cfg.headers['x-langfuse-ingestion-version'], '4');

    const url = buildExternalTraceUrl('trace-abc', {LANGFUSE_PROJECT_ID: 'proj-123'});
    assert.equal(url, 'https://cloud.langfuse.com/project/proj-123/traces/trace-abc');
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
          stage: 'FEYNMAN_PROBE',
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
      assert.equal(spans[0]?.attributes['gen_ai.usage.input_tokens'], 320);
    } finally {
      await telemetry.shutdown();
    }
  });
});
