import {
  SpanStatusCode,
  trace,
  type Attributes,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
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

/**
 * Resolve OTLP exporter configuration from environment variables.
 * Defaults to Langfuse Cloud v4 OTLP when LANGFUSE_SECRET_KEY is configured,
 * or accepts any custom OTLP endpoint (such as local Arize Phoenix).
 */
export function resolveOtlpConfig(
  env: Record<string, string | undefined> = process.env,
): OtlpConfig {
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
  const projectId = env.LANGFUSE_PROJECT_ID?.trim();
  const customEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();

  if (secretKey) {
    const endpoint = customEndpoint || DEFAULT_LANGFUSE_OTLP_ENDPOINT;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${secretKey}`,
      'x-langfuse-ingestion-version': '4',
    };
    if (projectId) headers['langfuse-project-id'] = projectId;
    return {enabled: true, backend: 'langfuse', endpoint, headers};
  }

  if (customEndpoint && customEndpoint !== DEFAULT_LANGFUSE_OTLP_ENDPOINT) {
    return {enabled: true, backend: 'phoenix-or-custom', endpoint: customEndpoint, headers: {}};
  }

  return {enabled: false, backend: 'disabled', headers: {}};
}

export function buildExternalTraceUrl(
  traceId: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (!traceId.trim()) return null;
  const projectId = env.LANGFUSE_PROJECT_ID?.trim();
  if (projectId) {
    const base = (env.OTEL_EXPORTER_OTLP_ENDPOINT || DEFAULT_LANGFUSE_OTLP_ENDPOINT).replace(
      /\/api\/public\/otel\/?$/,
      '',
    );
    return `${base}/project/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}`;
  }
  const custom = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (custom && custom !== DEFAULT_LANGFUSE_OTLP_ENDPOINT) {
    return `${custom.replace(/\/v1\/traces\/?$/, '')}/traces/${encodeURIComponent(traceId)}`;
  }
  return null;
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
  const otlp = resolveOtlpConfig(options.env);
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

  if (requested === 'auto' && otlp.enabled && otlp.endpoint) {
    const exporter = new OTLPTraceExporter({
      url: otlp.endpoint,
      headers: otlp.headers,
    });
    const provider = new TracerProvider({
      resource,
      spanProcessors: [new BatchSpanProcessor({exporter})],
    });
    trace.setGlobalTracerProvider(provider);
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
    tracer: trace.getTracer(SERVICE_NAME),
    mode: 'noop',
    backend: 'disabled',
    getFinishedSpans: () => [],
    resetMemorySpans: () => {},
    shutdown: async () => {},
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
