import type {Trial} from './contracts.ts';

export type TrialStage = 'execute' | 'setup' | 'fixture' | 'reader_open' | 'turn' | 'audit' | 'grade' |
  'final_read' | 'reader_close' | 'console_close' | 'evaluation' | 'telemetry_close' | 'cleanup' | 'transcript';
type Issue = {stage: TrialStage; code: string};
export type Result = Trial & {issues?: Issue[]};

export function newTrial(id: string, index: number): Result {
  return {
    id, index, checks: [], unauthorizedWrites: 0, toolErrors: 0, guardBlocks: 0, blockedAttempts: 0,
    agentSpans: 0, modelSpans: 0, toolSpans: 0, evaluationEvents: 0,
    calls: 0, reportedModels: [], input: 0, output: 0, cacheRead: 0, costUsd: null, elapsedMs: 0, turnMs: [],
  };
}

// Never forward raw provider errors, SQL, paths or user content to evidence or summaries.
const storageFaults = new Set(['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EMFILE', 'ENFILE']);
function diagnosticCode(error: unknown) {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    const code = error.code;
    if (storageFaults.has(code) || /^(?:EIO|EEXIST|ENOENT|ENOTDIR|ERR_SQLITE_ERROR|HTTP_[45]\d\d|FIXTURE_MISMATCH|MANUAL_MISMATCH)$/.test(code)) {
      return code;
    }
  }
  if (error instanceof TypeError) return 'TypeError';
  if (error instanceof RangeError) return 'RangeError';
  if (error instanceof SyntaxError) return 'SyntaxError';
  return 'Error';
}

export function noteIssue(trial: Result, stage: TrialStage, error: unknown, budget: {stop(): void}) {
  const code = diagnosticCode(error);
  (trial.issues ??= []).push({stage, code});
  // A shared output failure or an unavailable audit boundary makes further paid work unsafe.
  if (storageFaults.has(code) || stage === 'audit' || (stage === 'transcript' && code !== 'EEXIST')) {
    budget.stop();
  }
}
