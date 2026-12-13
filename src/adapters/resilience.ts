import Bottleneck from 'bottleneck';
import {
  ConsecutiveBreaker,
  DelegateBackoff,
  ExponentialBackoff,
  type IBackoff,
  type IRetryBackoffContext,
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
  /** Minimum spacing between job starts (default 400ms, or 2.5 starts/s). */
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
  if (!error || typeof error !== 'object') return false;
  const {status, statusCode} = error as {status?: unknown; statusCode?: unknown};
  return [status, statusCode].some(value => {
    if (typeof value !== 'number' && typeof value !== 'string') return false;
    const code = Number(value);
    return code === 429 || (Number.isInteger(code) && code >= 500 && code <= 599);
  });
}

/**
 * Combines Bottleneck minimum spacing and concurrency limits with Cockatiel exponential-backoff retry
 * and consecutive circuit breaking for in-process protection of external APIs (e.g., Notion MCP).
 */
export function createResilientExecutor(options: ResilienceOptions = {}): ResilientExecutor {
  const limiter = new Bottleneck({
    minTime: options.minTimeMs ?? 400,
    maxConcurrent: options.maxConcurrent ?? 2,
  });

  const policy = handleWhen(isTransientExternalError);
  const exponential = new ExponentialBackoff({
    initialDelay: options.initialDelayMs ?? 150,
    maxDelay: options.maxDelayMs ?? 2000,
  });
  const retryPolicy = retry(policy, {
    maxAttempts: options.maxAttempts ?? 3,
    backoff: new DelegateBackoff<IRetryBackoffContext<unknown>, IBackoff<unknown>>((context, previous) => {
      const state = previous ? previous.next(context) : exponential.next();
      const error = 'error' in context.result ? context.result.error : undefined;
      const minimum = error instanceof ExternalRateLimitError ? error.retryAfterMs ?? 0 : 0;
      // Node timers above the signed 32-bit range would retry almost immediately.
      if (minimum > 2_147_483_647) throw error;
      return {state, delay: Number.isFinite(minimum) ? Math.max(state.duration, minimum) : state.duration};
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
