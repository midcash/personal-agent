import {createModels} from '@earendil-works/pi-ai/models';
import {deepseekProvider} from '@earendil-works/pi-ai/providers/deepseek';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
} from '@earendil-works/pi-ai/providers/faux';
import type {JsonObject, ModelRef} from '@earendil-works/pi-durable';
import type {Context, Tracer} from '@opentelemetry/api';
import {traceModelStream} from './telemetry.ts';

export interface ConfiguredModels {
  readonly models: ReturnType<typeof createModels>;
  /** Default/fast tier model (routing, compaction, summaries). */
  readonly fastModel: ModelRef;
  /** Strong tier model (DAG planning, Feynman probing & judging). */
  readonly strongModel: ModelRef;
  readonly availableModels: readonly ModelRef[];
}

export interface ModelOptions {
  parentContext?: () => Context | undefined;
  offlineResponse?: FauxResponseFactory;
  boundedPlanning?: boolean;
}

function parseOptionalJsonObject(raw: string): JsonObject | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as JsonObject;
    }
  } catch {
    // Ignore non-JSON args.
  }
  return null;
}

const respondOffline: FauxResponseFactory = request => {
  const index = request.messages.findLastIndex(message => message.role === 'user');
  const user = request.messages[index];
  const text = user?.role === 'user' ? user.content : '';
  const result = request.messages.slice(index + 1).findLast(message => message.role === 'toolResult');
  if (result) {
    return fauxAssistantMessage(
      (result.isError ? '工具失败：' : '工具结果：') +
        result.content.filter(block => block.type === 'text').map(block => block.text).join('\n'),
    );
  }

  const [command = '', ...rest] = String(text).split(' ');
  const rawArgs = rest.join(' ').trim();
  if (command === '/search') {
    const parsed = parseOptionalJsonObject(rawArgs);
    return fauxAssistantMessage(fauxToolCall('web_search', parsed ?? {query: rawArgs}), {stopReason: 'toolUse'});
  }
  if (command === '/fetch') {
    const parsed = parseOptionalJsonObject(rawArgs);
    return fauxAssistantMessage(fauxToolCall('web_fetch', parsed ?? {url: rawArgs}), {stopReason: 'toolUse'});
  }
  return fauxAssistantMessage('离线回显（非真实模型）：' + text);
};

export function configureModels(
  offline: boolean,
  onModelCall: () => void,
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

  if (offline) {
    const faux = fauxProvider();
    const base = faux.provider;
    models.setProvider({
      ...base,
      streamSimple: (...args) => {
        onModelCall();
        faux.appendResponses([options.offlineResponse ?? respondOffline]);
        return traceModelStream(tracer, args[0], () => base.streamSimple(...args), options.parentContext?.());
      },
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
      onModelCall();
      if (options.boundedPlanning) {
        const timeout = AbortSignal.timeout(30_000);
        const signal = args[2]?.signal;
        args[2] = {
          ...args[2], maxRetries: 0, maxTokens: 900, temperature: 0,
          samplingParams: {...args[2]?.samplingParams, response_format: {type: 'json_object'}},
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        };
      }
      return traceModelStream(tracer, args[0], () => provider.streamSimple(...args), options.parentContext?.());
    }) as typeof provider.streamSimple,
  });

  return {
    models,
    fastModel: {provider: 'deepseek', modelId: fastId},
    strongModel: {provider: 'deepseek', modelId: strongId},
    availableModels: configured.map(candidate => ({provider: 'deepseek', modelId: candidate.id})),
  };
}
