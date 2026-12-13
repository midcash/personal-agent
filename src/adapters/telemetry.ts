import {
  ProxyTracerProvider,
  SpanKind,
  SpanStatusCode,
  type Attributes,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import type {AssistantMessageEventStream} from '@earendil-works/pi-ai';
import type {ToolRegistration} from '@earendil-works/pi-durable';
import {OTLPTraceExporter} from '@opentelemetry/exporter-trace-otlp-http';
import {resourceFromAttributes} from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace';

export const DEFAULT_LANGFUSE_OTLP_ENDPOINT = 'https://cloud.langfuse.com/api/public/otel';
export const SERVICE_NAME = 'chronomind-harness';

export interface OtlpConfig {
  readonly enabled: boolean;
  readonly backend: 'langfuse' | 'phoenix-or-custom' | 'disabled';
  readonly endpoint?: string;
  readonly headers: Record<string, string>;
}

// The JS exporter's explicit URL is signal-specific, even for an OTLP base URL.
function traceTarget(configured?: string) {
  const url = new URL(configured?.trim() || DEFAULT_LANGFUSE_OTLP_ENDPOINT);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Expected an HTTP(S) OTEL_EXPORTER_OTLP_ENDPOINT without credentials');
  }
  const configuredBase = url.pathname.replace(/\/+$/, '').replace(/\/v1\/traces$/, '');
  const cloud = url.protocol === 'https:' && /^(?:(?:us|jp|hipaa)\.)?cloud\.langfuse\.com$/.test(url.host);
  const base = cloud && !configuredBase ? '/api/public/otel' : configuredBase;
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  const langfuse = (cloud || local) && base === '/api/public/otel';
  url.pathname = base + '/v1/traces';
  url.hash = '';
  return {langfuse, endpoint: url.href, uiBase: langfuse ? url.origin : url.origin + base};
}

export function resolveOtlpConfig(
  env: Record<string, string | undefined> = process.env,
): OtlpConfig {
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
  const projectId = env.LANGFUSE_PROJECT_ID?.trim();
  const {endpoint, langfuse} = traceTarget(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  if (!langfuse) {
    return {enabled: true, backend: 'phoenix-or-custom', endpoint, headers: {}};
  }
  if (!secretKey && !projectId) {
    return {enabled: false, backend: 'disabled', headers: {}};
  }
  if (!secretKey || !projectId) {
    throw new Error('Langfuse requires both LANGFUSE_SECRET_KEY and LANGFUSE_PROJECT_ID');
  }
  return {
    enabled: true, backend: 'langfuse', endpoint,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'langfuse-project-id': projectId,
      'x-langfuse-ingestion-version': '4',
    },
  };
}

export function buildExternalTraceUrl(
  traceId: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (!traceId.trim()) return null;
  const {langfuse, uiBase} = traceTarget(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  if (!langfuse) return `${uiBase}/traces/${encodeURIComponent(traceId)}`;
  const projectId = env.LANGFUSE_PROJECT_ID?.trim();
  return projectId ? `${uiBase}/project/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}` : null;
}

export interface TelemetryRuntime {
  readonly tracer: Tracer;
  readonly mode: 'otlp' | 'memory' | 'noop';
  readonly backend: OtlpConfig['backend'];
  getFinishedSpans(): readonly ReadableSpan[];
  resetMemorySpans(): void;
  shutdown(): Promise<void>;
}

export interface InitTelemetryOptions {
  readonly mode?: 'auto' | 'memory' | 'noop';
  readonly env?: Record<string, string | undefined>;
}

export function createTelemetry(options: InitTelemetryOptions = {}): TelemetryRuntime {
  const requested = options.mode ?? 'auto';
  const resource = resourceFromAttributes({'service.name': SERVICE_NAME});

  if (requested === 'memory') {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      resource,
      spanProcessors: [new SimpleSpanProcessor({exporter})],
    });
    return {
      tracer: provider.getTracer(SERVICE_NAME),
      mode: 'memory',
      backend: 'disabled',
      getFinishedSpans: () => exporter.getFinishedSpans(),
      resetMemorySpans: () => exporter.reset(),
      shutdown: async () => {
        await provider.shutdown();
      },
    };
  }

  const otlp = requested === 'auto' ? resolveOtlpConfig(options.env) : undefined;
  if (otlp?.enabled && otlp.endpoint) {
    const exporter = new OTLPTraceExporter({
      url: otlp.endpoint,
      headers: otlp.headers,
    });
    const provider = new TracerProvider({
      resource,
      spanProcessors: [new BatchSpanProcessor({exporter})],
    });
    return {
      tracer: provider.getTracer(SERVICE_NAME),
      mode: 'otlp',
      backend: otlp.backend,
      getFinishedSpans: () => [],
      resetMemorySpans: () => {},
      shutdown: async () => {
        await provider.shutdown();
      },
    };
  }

  return {
    tracer: new ProxyTracerProvider().getTracer(SERVICE_NAME),
    mode: 'noop',
    backend: 'disabled',
    getFinishedSpans: () => [],
    resetMemorySpans: () => {},
    shutdown: async () => {},
  };
}

// Actual requests may carry private prompts, tool arguments, URLs or provider errors.
// Export only bounded metadata and counters, including on a failed stream or tool.
function endOperation(span: Span, failure?: string): void {
  if (failure) span.setAttribute('error.type', failure);
  span.setStatus({code: failure ? SpanStatusCode.ERROR : SpanStatusCode.OK});
  span.end();
}

export function traceModelStream(
  tracer: Tracer | undefined,
  model: {provider: string; id: string},
  start: () => AssistantMessageEventStream,
): AssistantMessageEventStream {
  if (!tracer) return start();
  const span = tracer.startSpan(`chat ${model.id}`, {
    kind: SpanKind.CLIENT,
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': model.provider,
      'gen_ai.system': model.provider,
      'gen_ai.request.model': model.id,
    },
  });
  try {
    const stream = start();
    // result() observes completion without draining the consumer's event iterator.
    void stream.result().then(({usage, stopReason, responseModel, model}) => {
      const input = usage.input + usage.cacheRead + usage.cacheWrite;
      span.setAttributes({
        'gen_ai.response.model': responseModel ?? model,
        'gen_ai.response.finish_reasons': [stopReason],
        'gen_ai.usage.input_tokens': input,
        'gen_ai.usage.output_tokens': usage.output,
        'gen_ai.usage.cache_read.input_tokens': usage.cacheRead,
        'gen_ai.usage.cache_creation.input_tokens': usage.cacheWrite,
        'chronomind.cache_hit_ratio': input ? usage.cacheRead / input : 0,
        'chronomind.cost_usd': usage.cost.total,
      });
      endOperation(span, stopReason === 'error' || stopReason === 'aborted' ? stopReason : undefined);
    }, () => endOperation(span, 'stream_error'));
    return stream;
  } catch (error) {
    endOperation(span, 'request_error');
    throw error;
  }
}

export function traceTool(tracer: Tracer, tool: ToolRegistration): ToolRegistration {
  return {
    ...tool,
    async execute(args, api, context) {
      const span = tracer.startSpan(`execute_tool ${tool.name}`, {
        attributes: {'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': tool.name},
      });
      try {
        const result = await tool.execute(args, api, context);
        endOperation(span, result.isError ? 'tool_error' : undefined);
        return result;
      } catch (error) {
        endOperation(span, 'tool_error');
        throw error;
      }
    },
  };
}

export interface GenAiSpanMeta {
  readonly operationName: string;
  readonly system: string;
  readonly model: string;
  readonly taskId?: string;
  readonly stage?: string;
  readonly attributes?: Attributes;
}

/** Run an async operation inside a standard OTel GenAI Semantic Conventions span. */
export async function withGenAiSpan<T>(
  tracer: Tracer,
  meta: GenAiSpanMeta,
  fn: (span: Span) => Promise<T>,
): Promise<{result: T; traceId: string}> {
  return tracer.startActiveSpan(
    meta.operationName,
    {
      attributes: {
        'gen_ai.operation.name': meta.operationName,
        'gen_ai.system': meta.system,
        'gen_ai.request.model': meta.model,
        ...(meta.taskId ? {'chronomind.task_id': meta.taskId} : {}),
        ...(meta.stage ? {'chronomind.stage': meta.stage} : {}),
        ...(meta.attributes ?? {}),
      },
    },
    async span => {
      try {
        const result = await fn(span);
        span.setStatus({code: SpanStatusCode.OK});
        const traceId = span.spanContext().traceId;
        span.end();
        return {result, traceId};
      } catch (error) {
        span.recordException(error instanceof Error ? error : new Error(String(error)));
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: error instanceof Error ? error.message : String(error),
        });
        span.end();
        throw error;
      }
    },
  );
}
