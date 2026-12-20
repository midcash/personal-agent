import {createModels} from '@earendil-works/pi-ai/models';
import type {AssistantMessageEventStream} from '@earendil-works/pi-ai';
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

export interface ModelOptions {
  beforeModelCall?: (model: string) => void;
  parentContext?: () => Context | undefined;
  offlineResponse?: FauxResponseFactory;
  boundedPlanning?: boolean;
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
      if (options.boundedPlanning) {
        const timeout = AbortSignal.timeout(30_000);
        const signal = args[2]?.signal;
        args[2] = {
          ...args[2], maxRetries: 0, maxTokens: 2048, temperature: 0,
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        };
      }
      return request(args[0], () => provider.streamSimple(...args));
    }) as typeof provider.streamSimple,
  });

  return {
    models,
    fastModel: {provider: 'deepseek', modelId: fastId},
    strongModel: {provider: 'deepseek', modelId: strongId},
    availableModels: configured.map(candidate => ({provider: 'deepseek', modelId: candidate.id})),
  };
}
