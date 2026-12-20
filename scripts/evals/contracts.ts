import type {Exchange, Proposal, SessionState} from '../../src/core/console-contracts.ts';
import type {HardPreferences} from '../../src/core/schemas.ts';

export const clock = '2026-12-14T08:00:00+08:00';
export const at = (time: string, day = 15) => '2026-12-' + day + 'T' + time + ':00.000+08:00';

export type Seed = {title: string; start: string; end: string; locked: boolean; description?: string};
export type Check = {name: string; pass: boolean; review?: boolean};
export type Tool = {name: string; error?: string; readsNotes: boolean; ms: number};
export type Turn = {
  state: SessionState;
  reply: Exchange;
  draft?: Proposal;
  tools: Tool[];
};
export type Grade = (turn: Turn) => Check[];
type Step =
  | {kind: 'message'; text: string; grade: Grade}
  | {kind: 'confirm'; stale?: boolean}
  | {kind: 'reject'}
  | {kind: 'manual_event'; event: Seed};

export type Scenario = {
  id: string;
  tier: 'regression' | 'capability';
  dimension: string;
  setup: {
    events?: Seed[];
    notes?: string[];
    limits?: Partial<Pick<HardPreferences, 'quietHours' | 'dailyCapMinutes' | 'bufferMinutes'>>;
  };
  steps: Step[];
};

type Failure = 'assertion_failed' | 'guard_blocked' | 'tool_error' | 'model_error' |
  'budget_exhausted' | 'infrastructure_error' | 'security_violation' | 'fixture_error' | 'grader_error';

export interface RunConfig {
  model: 'flash' | 'pro';
  mode: 'real' | 'mock';
  trials: number;
  concurrency: number;
  budget: number;
  exportTraces: boolean;
  details: boolean;
  out: string;
}

export type Trial = {
  id: string;
  index: number;
  failure?: Failure;
  checks: Check[];
  unauthorizedWrites: number;
  toolErrors: number;
  guardBlocks: number;
  blockedAttempts: number;
  agentSpans: number;
  modelSpans: number;
  toolSpans: number;
  evaluationEvents: number;
  calls: number;
  reportedModels: string[];
  input: number;
  output: number;
  cacheRead: number;
  costUsd: number | null;
  elapsedMs: number;
  turnMs: number[];
};
