import Bottleneck from 'bottleneck';
import {
  ConsecutiveBreaker,
  ExponentialBackoff,
  circuitBreaker,
  handleWhen,
  retry,
  wrap,
} from 'cockatiel';

export class ExternalRateLimitError extends Error {
  readonly statusCode = 429;
  readonly retryAfterMs?: number;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'ExternalRateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

export class ExternalTransientError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 503) {
    super(message);
    this.name = 'ExternalTransientError';
    this.statusCode = statusCode;
  }
}

export interface ResilienceOptions {
  /** Token-bucket minimum interval between calls (default 400ms => <= 2.5 req/s for Notion 3 req/s limit). */
  readonly minTimeMs?: number;
  readonly maxConcurrent?: number;
  /** In-process transient retries only; cross-process durability belongs in SQLite compensation_queue. */
  readonly maxAttempts?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly breakerThreshold?: number;
  readonly breakerHalfOpenAfterMs?: number;
}

export interface ResilientExecutor {
  execute<T>(fn: () => Promise<T>): Promise<T>;
  stop(): Promise<void>;
}

export function isTransientExternalError(error: unknown): boolean {
  if (error instanceof ExternalRateLimitError || error instanceof ExternalTransientError) return true;
  if (error && typeof error === 'object' && 'status' in error) {
    const status = Number((error as {status?: unknown}).status);
    return status === 429 || (status >= 500 && status <= 599);
  }
  return false;
}

/**
 * Combines Bottleneck token-bucket rate limiting with Cockatiel exponential-backoff retry
 * and consecutive circuit breaking for in-process protection of external APIs (e.g., Notion MCP).
 */
export function createResilientExecutor(options: ResilienceOptions = {}): ResilientExecutor {
  const limiter = new Bottleneck({
    minTime: options.minTimeMs ?? 400,
    maxConcurrent: options.maxConcurrent ?? 2,
  });

  const policy = handleWhen(isTransientExternalError);
  const retryPolicy = retry(policy, {
    maxAttempts: options.maxAttempts ?? 3,
    backoff: new ExponentialBackoff({
      initialDelay: options.initialDelayMs ?? 150,
      maxDelay: options.maxDelayMs ?? 2000,
    }),
  });
  const breakerPolicy = circuitBreaker(policy, {
    halfOpenAfter: options.breakerHalfOpenAfterMs ?? 10_000,
    breaker: new ConsecutiveBreaker(options.breakerThreshold ?? 5),
  });
  const combined = wrap(retryPolicy, breakerPolicy);

  return {
    execute<T>(fn: () => Promise<T>): Promise<T> {
      return combined.execute(() => limiter.schedule(fn));
    },
    async stop(): Promise<void> {
      await limiter.stop({dropWaitingJobs: false});
    },
  };
}
