import type {Parameters as FcParameters} from 'fast-check';

/**
 * Default deterministic seed used by `npm run check` and PR CI so property tests
 * stay 100% reproducible with zero random PR flakiness.
 *
 * Overrides via environment variables:
 *   PBT_SEED=random   -> fresh random seed on each run (prints failing seed)
 *   PBT_SEED=<int>    -> replay or explore a specific integer seed
 *   PBT_RUNS=<int>    -> override run count for pure properties (and scale stateful runs)
 */
export const DEFAULT_PBT_SEED = 20261207;

function parseSeedEnv(): number | 'random' {
  const raw = process.env.PBT_SEED?.trim();
  if (!raw) return DEFAULT_PBT_SEED;
  if (raw.toLowerCase() === 'random') return 'random';
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`Invalid PBT_SEED="${raw}": expected an integer or "random"`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid PBT_SEED="${raw}": out of safe integer range`);
  }
  return parsed;
}

function parseRunsEnv(): number | undefined {
  const raw = process.env.PBT_RUNS?.trim();
  if (!raw) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid PBT_RUNS="${raw}": expected a positive integer`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid PBT_RUNS="${raw}": expected >= 1`);
  }
  return parsed;
}

export interface PbtOptions {
  readonly numRuns?: number;
  readonly seedOffset?: number;
  readonly stateful?: boolean;
}

export function pbtParams(options: PbtOptions = {}): FcParameters<unknown> {
  const defaultRuns = options.numRuns ?? (options.stateful ? 40 : 120);
  const envRuns = parseRunsEnv();
  const numRuns = envRuns !== undefined
    ? (options.stateful ? Math.max(10, Math.round((envRuns * defaultRuns) / 120)) : envRuns)
    : defaultRuns;

  const seedMode = parseSeedEnv();
  const params: FcParameters<unknown> = {numRuns};

  if (seedMode !== 'random') {
    const offset = options.seedOffset ?? 0;
    params.seed = seedMode === DEFAULT_PBT_SEED ? seedMode + offset : seedMode;
  }

  return params;
}
