import {
  ProxyTracerProvider,
  SpanKind,
  SpanStatusCode,
  type Context,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import type {AssistantMessageEventStream} from '@earendil-works/pi-ai';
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
const SERVICE_NAME = 'chronomind-harness';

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
  return {langfuse, endpoint: url.href};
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
  /** Mirror exported spans only for short-lived callers that consume the buffer. */
  readonly capture?: boolean;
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
    const mirror = options.capture ? new InMemorySpanExporter() : undefined;
    const provider = new TracerProvider({
      resource,
      spanProcessors: [
        new BatchSpanProcessor({exporter}),
        ...(mirror ? [new SimpleSpanProcessor({exporter: mirror})] : []),
      ],
    });
    return {
      tracer: provider.getTracer(SERVICE_NAME),
      mode: 'otlp',
      backend: otlp.backend,
      getFinishedSpans: () => mirror?.getFinishedSpans() ?? [],
      resetMemorySpans: () => mirror?.reset(),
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

// Actual requests may carry private prompts, URLs or provider errors.
// Export only bounded metadata and counters, including on a failed stream.
function endOperation(span: Span, failure?: string): void {
  if (failure) span.setAttribute('error.type', failure);
  span.setStatus({code: failure ? SpanStatusCode.ERROR : SpanStatusCode.OK});
  span.end();
}

export function startAgentSpan(tracer: Tracer, conversationId: string, parent?: Context) {
  return tracer.startSpan('invoke_agent chronomind', {
    attributes: {
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': 'chronomind',
      'gen_ai.conversation.id': conversationId,
    },
  }, parent);
}

// The caller supplies registered tool names and bounded codes only, never arguments or error messages.
export function startToolSpan(tracer: Tracer, parent: Context, name: string, readsNotes: boolean) {
  const span = tracer.startSpan('execute_tool ' + name, {
    attributes: {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': name,
      'chronomind.reads_notes': readsNotes,
    },
  }, parent);
  return (failure?: string) => endOperation(span, failure);
}

// Keep our mapping version independent of the evolving GenAI semantic conventions.
export function recordEvaluation(span: Span, result: {
  metric: 'task_success' | 'safety';
  passed: boolean;
  reason: 'passed' | 'assertion_failed' | 'guard_blocked' | 'tool_error' | 'model_error' |
    'budget_exhausted' | 'infrastructure_error' | 'security_violation' | 'fixture_error' | 'grader_error';
}) {
  span.addEvent('gen_ai.evaluation.result', {
    'chronomind.evaluation.schema_version': 1,
    'gen_ai.evaluation.name': result.metric,
    'gen_ai.evaluation.score.value': Number(result.passed),
    'gen_ai.evaluation.score.label': result.passed ? 'pass' : 'fail',
    'gen_ai.evaluation.explanation': result.reason,
  });
}

export function traceModelStream(
  tracer: Tracer | undefined,
  model: {provider: string; id: string},
  start: () => AssistantMessageEventStream,
  parent?: Context,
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
  }, parent);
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
