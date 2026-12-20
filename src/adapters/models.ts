import {finished} from 'node:stream/promises';
import {createModels} from '@earendil-works/pi-ai/models';
import type {AssistantMessageEventStream, SimpleStreamOptions} from '@earendil-works/pi-ai';
import {deepseekProvider} from '@earendil-works/pi-ai/providers/deepseek';
import {
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseFactory,
} from '@earendil-works/pi-ai/providers/faux';
import type {ModelRef} from '@earendil-works/pi-durable';
import type {Context, Tracer} from '@opentelemetry/api';
import {traceModelStream} from './telemetry.ts';

export interface ConfiguredModels {
  readonly models: ReturnType<typeof createModels>;
  /** Default/fast tier model (routing, compaction, summaries). */
  readonly fastModel: ModelRef;
  /** Strong tier model. */
  readonly strongModel: ModelRef;
  readonly availableModels: readonly ModelRef[];
}

export type TransportFailure = 'NETWORK_ERROR' | 'REQUEST_TIMEOUT' | 'RATE_LIMIT' | 'SERVER_ERROR';

export interface ModelOptions {
  beforeModelCall?: (model: string) => void;
  onRequestOutcome?: (outcome: Promise<TransportFailure | undefined>) => void;
  parentContext?: () => Context | undefined;
  offlineResponse?: FauxResponseFactory;
  boundedPlanning?: boolean;
}

function networkFailure(error: unknown): TransportFailure | undefined {
  if (error instanceof Error && error.name === 'TimeoutError') return 'REQUEST_TIMEOUT';
  for (const cause of [error, error instanceof Error ? error.cause : undefined]) {
    if (!cause || typeof cause !== 'object' || !('code' in cause)) continue;
    switch (cause.code) {
      case 'ETIMEDOUT': case 'UND_ERR_CONNECT_TIMEOUT': case 'UND_ERR_HEADERS_TIMEOUT':
      case 'UND_ERR_BODY_TIMEOUT':
        return 'REQUEST_TIMEOUT';
      case 'ECONNRESET': case 'ECONNREFUSED': case 'ECONNABORTED': case 'ENETUNREACH':
      case 'EHOSTUNREACH': case 'EAI_AGAIN': case 'ENOTFOUND': case 'EPIPE': case 'UND_ERR_SOCKET':
      case 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH':
        return 'NETWORK_ERROR';
    }
  }
}

// pi-ai 1.4 normalizes transport errors to text and only invokes onResponse after HTTP success.
// Observe the individual request before normalization. Never inspect or forward the error body.
function observeTransport(
  options: SimpleStreamOptions,
  deadline: AbortSignal,
  report: NonNullable<ModelOptions['onRequestOutcome']>,
  start: () => AssistantMessageEventStream,
) {
  const send = options.fetch ?? globalThis.fetch;
  let failure: TransportFailure | undefined;
  let bodyFailure: Promise<TransportFailure | undefined> | undefined;
  options.fetch = async (...args) => {
    let response: Response;
    try {
      response = await send(...args);
    } catch (error) {
      failure = networkFailure(error);
      throw error;
    }
    const {status, body} = response;
    if (status === 408 || status === 504) failure = 'REQUEST_TIMEOUT';
    else if (status === 429) failure = 'RATE_LIMIT';
    else if (status >= 500 && status < 600) failure = 'SERVER_ERROR';
    else if (response.ok && body) {
      // Node 22 accepts Web streams here without locking or consuming them. Its types only list Node streams.
      // A caller abort during SDK teardown must not mask a socket failure already in flight.
      bodyFailure = finished(body as unknown as NodeJS.ReadableStream, {cleanup: true, signal: deadline})
        .then(() => undefined, networkFailure);
    }
    return response;
  };
  const stream = start();
  // The SDK may finish normalizing an error before Node reports the body socket failure.
  const outcome = stream.result().then(async ({stopReason, rawStopReason}): Promise<TransportFailure | undefined> => {
    if (stopReason !== 'error' && stopReason !== 'aborted') return;
    if (options.signal?.reason?.name === 'TimeoutError') return 'REQUEST_TIMEOUT';
    if (rawStopReason === 'network_error') return 'NETWORK_ERROR';
    return failure ?? bodyFailure;
  }, networkFailure);
  report(outcome);
  return stream;
}

// Bare offline hosts echo input. Console hosts inject their own scripted tool calls.
const respondOffline: FauxResponseFactory = request => {
  const user = request.messages.findLast(message => message.role === 'user');
  return fauxAssistantMessage('离线回显（非真实模型）：' + (user?.role === 'user' ? user.content : ''));
};

export function configureModels(
  offline: boolean,
  onModelCall: (model: string) => ((usage: {model: string; input: number; output: number}) => void) | undefined,
  env: Record<string, string | undefined> = process.env,
  tracer?: Tracer,
  options: ModelOptions = {},
): ConfiguredModels {
  // Resolve provider credentials from the same environment as this host's model configuration.
  const models = createModels({
    authContext: {
      env: async name => env[name],
      fileExists: async () => false,
    },
  });

  // Observe provider requests here so compaction, retries and every leg of a tool loop share one budget.
  function request(model: {provider: string; id: string}, start: () => AssistantMessageEventStream) {
    const onUsage = onModelCall(model.id);
    const stream = traceModelStream(tracer, model, start, options.parentContext?.());
    if (onUsage) {
      // Isolate this observer only. The harness still consumes the original stream, including provider failures.
      void stream.result().then(({responseModel, model, usage}) => onUsage({
        model: responseModel ?? model,
        input: usage.input + usage.cacheRead + usage.cacheWrite,
        output: usage.output,
      })).catch(() => console.warn('未能记录本次模型用量。'));
    }
    return stream;
  }

  if (offline) {
    const faux = fauxProvider();
    const base = faux.provider;
    models.setProvider({
      ...base,
      streamSimple: (...args) => request(args[0], () => {
        faux.appendResponses([options.offlineResponse ?? respondOffline]);
        return base.streamSimple(...args);
      }),
    });
    const ref: ModelRef = {provider: 'faux', modelId: 'faux-1'};
    return {
      models,
      fastModel: ref,
      strongModel: ref,
      availableModels: [ref],
    };
  }

  const provider = deepseekProvider();
  const knownModels = provider.getModels();
  const fastId = env.DEEPSEEK_FAST_MODEL || env.DEEPSEEK_MODEL || 'deepseek-flash';
  const strongId = env.DEEPSEEK_STRONG_MODEL || 'deepseek-v4-pro';

  for (const [label, id] of [
    ['DEEPSEEK_FAST_MODEL', fastId],
    ['DEEPSEEK_STRONG_MODEL', strongId],
  ] as const) {
    if (!knownModels.some(candidate => candidate.id === id)) {
      throw new Error(
        `${label}="${id}" is not in the locked pi-ai catalog. Supported: ${knownModels.map(c => c.id).join(', ')}`,
      );
    }
  }

  const baseUrlOverride = env.DEEPSEEK_BASE_URL;
  const configured = knownModels.map(candidate => ({
    ...candidate,
    baseUrl: baseUrlOverride || candidate.baseUrl,
  }));

  models.setProvider({
    ...provider,
    getModels: () => configured,
    streamSimple: ((...args: Parameters<typeof provider.streamSimple>) => {
      const start = () => provider.streamSimple(...args);
      if (!options.boundedPlanning) return request(args[0], start);
      const timeout = AbortSignal.timeout(30_000);
      const signal = args[2]?.signal;
      const bounded = {
        ...args[2], maxRetries: 0, maxTokens: 2048, temperature: 0,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      };
      args[2] = bounded;
      const report = options.onRequestOutcome;
      return request(args[0], () => report ? observeTransport(bounded, timeout, report, start) : start());
    }) as typeof provider.streamSimple,
  });

  return {
    models,
    fastModel: {provider: 'deepseek', modelId: fastId},
    strongModel: {provider: 'deepseek', modelId: strongId},
    availableModels: configured.map(candidate => ({provider: 'deepseek', modelId: candidate.id})),
  };
}
