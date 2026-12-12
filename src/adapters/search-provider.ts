import {z} from 'zod';
import type {SearchProviderPort, SearchQueryInput, SearchResponse} from '../core/ports.ts';
import {SearchHitSchema} from '../core/schemas.ts';
import {executeWebSearch, type WebToolsDeps} from './web-tools.ts';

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
 * - Prefers Tavily when TAVILY_API_KEY is configured (clean LLM-oriented snippets + scores).
 * - Automatically degrades to built-in multi-engine web_search when unset or on Tavily failure.
 */
export function createHybridSearchProvider(options: HybridSearchProviderOptions = {}): SearchProviderPort {
  const tavilyKey = options.tavilyApiKey?.trim();
  const fetchFn = options.fetchFn ?? options.webToolsDeps?.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function searchTavily(input: SearchQueryInput): Promise<SearchResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Tavily search timed out')), timeoutMs);
    const onParentAbort = () => controller.abort(input.signal?.reason);
    input.signal?.addEventListener('abort', onParentAbort, {once: true});

    try {
      const response = await fetchFn(TAVILY_ENDPOINT, {
        method: 'POST',
        signal: controller.signal,
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          api_key: tavilyKey,
          query: input.query,
          max_results: input.limit ?? 5,
          search_depth: 'basic',
        }),
      });
      if (!response.ok) {
        throw new Error(`Tavily HTTP ${response.status}`);
      }
      const parsed = TavilyResponseSchema.parse(await response.json());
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
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onParentAbort);
    }
  }

  return {
    async search(input: SearchQueryInput): Promise<SearchResponse> {
      let degradedReason: string | undefined;
      if (tavilyKey && !options.webToolsDeps?.offline) {
        try {
          return await searchTavily(input);
        } catch (error) {
          degradedReason = error instanceof Error ? error.message : String(error);
        }
      }

      const fallback = await executeWebSearch(
        {query: input.query, limit: input.limit ?? 5, engine: 'auto', abortSignal: input.signal},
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
