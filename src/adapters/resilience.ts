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

/** Undefined means permanent failure. Zero leaves the delay to exponential backoff. */
function retryDelayFloor(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const {status, statusCode, retryAfterMs} = error as {
    status?: unknown; statusCode?: unknown; retryAfterMs?: unknown;
  };
  const codes = [status, statusCode].map(value => typeof value === 'string' ? Number(value) : value);
  if (codes.includes(429)) {
    return typeof retryAfterMs === 'number' && retryAfterMs > 0 ? Math.ceil(retryAfterMs) : 0;
  }
  if (error instanceof ExternalTransientError ||
      codes.some(code => typeof code === 'number' && Number.isInteger(code) && code >= 500 && code <= 599)) {
    return 0;
  }
  return undefined;
}

export function isTransientExternalError(error: unknown): boolean {
  return retryDelayFloor(error) !== undefined;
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
      const minimum = retryDelayFloor(error) ?? 0;
      // Node timers above the signed 32-bit range would retry almost immediately.
      if (minimum > 2_147_483_647) throw error;
      return {state, delay: Math.max(state.duration, minimum)};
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
