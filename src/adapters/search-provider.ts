import {z} from 'zod';
import type {SearchProviderPort, SearchQueryInput, SearchResponse} from '../core/ports.ts';
import {SearchHitSchema} from '../core/schemas.ts';
import {executeWebSearch, normalizeSearchInput, type WebToolsDeps} from './web-tools.ts';

const TAVILY_ENDPOINT = 'https://api.tavily.com/search';

const TavilyResponseSchema = z.object({
  results: z.array(
    z.object({
      title: z.string().min(1),
      url: z.string().url(),
      content: z.string().default(''),
      score: z.number().min(0).max(1).optional(),
    }),
  ),
});

export interface HybridSearchProviderOptions {
  readonly tavilyApiKey?: string;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly webToolsDeps?: WebToolsDeps;
  readonly timeoutMs?: number;
}

/**
 * Dual-path search adapter:
 * - Prefers Tavily when the caller passes tavilyApiKey and networking is allowed.
 * - Uses multi-engine web_search when unset or on provider failure, never on caller cancellation.
 */
export function createHybridSearchProvider(options: HybridSearchProviderOptions = {}): SearchProviderPort {
  const tavilyKey = options.tavilyApiKey?.trim();
  const fetchFn = options.fetchFn ?? options.webToolsDeps?.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function searchTavily(query: string, limit: number, parent?: AbortSignal): Promise<SearchResponse> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;

    const response = await fetchFn(TAVILY_ENDPOINT, {
      method: 'POST',
      signal,
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({api_key: tavilyKey, query, max_results: limit, search_depth: 'basic'}),
    });
    if (!response.ok || signal.aborted) {
      await response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
      throw new Error(`Tavily HTTP ${response.status}`);
    }
    const parsed = TavilyResponseSchema.parse(await response.json());
    signal.throwIfAborted();
    return {
      provider: 'tavily',
      degraded: false,
      hits: parsed.results.map(item =>
        SearchHitSchema.parse({
          title: item.title,
          url: item.url,
          snippet: item.content,
          source: 'tavily',
          score: item.score,
        }),
      ),
    };
  }

  return {
    async search(input: SearchQueryInput): Promise<SearchResponse> {
      input.signal?.throwIfAborted();
      const {query, limit} = normalizeSearchInput(input);
      let degradedReason: string | undefined;
      if (tavilyKey && !options.webToolsDeps?.offline) {
        try {
          return await searchTavily(query, limit, input.signal);
        } catch (error) {
          input.signal?.throwIfAborted();
          degradedReason = error instanceof Error ? error.message : String(error);
        }
      }

      const fallback = await executeWebSearch(
        {query, limit, engine: 'auto', abortSignal: input.signal},
        options.webToolsDeps,
      );
      return {
        provider: 'web_tools',
        degraded: Boolean(degradedReason),
        degradedReason,
        hits: fallback.results.map(item =>
          SearchHitSchema.parse({
            title: item.title,
            url: item.url,
            snippet: item.snippet,
            source: item.engine,
          }),
        ),
      };
    },
  };
}
