import {trace, ROOT_CONTEXT, SpanStatusCode, type Context, type Span, type Tracer} from '@opentelemetry/api';
import {startAgentSpan, startToolSpan, type TelemetryRuntime} from '../../adapters/telemetry.ts';
import type {Exchange, ModelMode} from '../../core/console-contracts.ts';
import type {Plan, Replay} from '../../core/planning.ts';

interface ObservabilityOptions {
  sessionId: string;
  initialReplayCount: number;
  log: (record: Record<string, unknown>) => void;
  parentContext?: Context;
  sharedTelemetry?: TelemetryRuntime;
}

interface TurnOptions {
  runId: string;
  kind: 'text' | 'decision';
  model: ModelMode;
  host?: {readonly telemetry: TelemetryRuntime};
}

export function createSessionObservability(options: ObservabilityOptions) {
  const {sessionId, initialReplayCount, log, parentContext, sharedTelemetry} = options;
  let current: {runId: string; entries: Replay[]; span: Span} | undefined;
  let replayCount = initialReplayCount;

  function onReplay(entry: Replay) {
    // Recovery also appends committed rows before any turn. Account for them before observers can throw.
    current?.entries.push(entry);
    replayCount++;
    current?.span.addEvent('planning.' + entry.operation, {
      version: entry.version,
      item: entry.item,
      outcome: entry.outcome,
      elapsed_ms: entry.elapsedMs,
    });
    log({
      sessionId,
      runId: current?.runId,
      operation: entry.operation,
      version: entry.version,
      item: entry.item,
      outcome: entry.outcome,
      elapsedMs: entry.elapsedMs,
      usage: entry.usage,
    });
  }

  function currentParentContext() {
    return current ? trace.setSpan(ROOT_CONTEXT, current.span) : undefined;
  }

  function onToolStart(tracer: Tracer | undefined, name: string, readsNotes: boolean) {
    const parent = currentParentContext();
    if (tracer && parent) return startToolSpan(tracer, parent, name, readsNotes);
  }

  function beginTurn({runId, kind, model, host}: TurnOptions) {
    const entries: Replay[] = [];
    const tracer = host?.telemetry.tracer ?? trace.getTracer('console');
    const span = kind === 'text'
      ? startAgentSpan(tracer, sessionId, parentContext)
      : tracer.startSpan('console.decision', {}, parentContext);
    span.setAttributes({'session.id': sessionId, 'chronomind.run_id': runId, 'chronomind.model_mode': model});
    const traceId = span.spanContext().traceId;
    const offset = replayCount;
    const start = performance.now();
    current = {runId, entries, span};

    function end() {
      try {
        try {
          span.end();
        } finally {
          if (host?.telemetry !== sharedTelemetry) host?.telemetry.resetMemorySpans();
        }
      } finally {
        current = undefined;
      }
    }

    try {
      log({sessionId, runId, traceId, operation: kind, model});
    } catch (error) {
      end();
      throw error;
    }

    function markResult(result: Exchange, plan: Plan | undefined) {
      span.setAttributes({
        'chronomind.proposal_id': plan?.id,
        'chronomind.version': plan?.version,
        'chronomind.writes': result.writes,
        'chronomind.verified': result.verified,
        'chronomind.outcome': result.outcome,
        'chronomind.state': plan?.status,
      });
      const failed = result.outcome === 'error' || plan?.status === 'failed' || plan?.status === 'unresolved';
      if (failed) span.setAttribute('error.type', 'turn_failed');
      span.setStatus({code: failed ? SpanStatusCode.ERROR : SpanStatusCode.OK});
    }

    function logComplete(result: Exchange, plan: Plan | undefined) {
      log({
        sessionId,
        runId,
        traceId,
        operation: 'complete',
        status: plan?.status,
        version: plan?.version,
        proposalId: plan?.id,
        writes: result.writes,
        verified: result.verified,
        elapsedMs: result.elapsedMs,
        outcome: result.outcome,
      });
    }

    function markError() {
      span.setAttribute('error.type', 'delivery_failed').setStatus({code: SpanStatusCode.ERROR});
    }

    return {
      traceId,
      offset,
      entries,
      elapsedMs: () => Math.round(performance.now() - start),
      markResult,
      logComplete,
      markError,
      end,
    };
  }

  return {beginTurn, currentParentContext, onReplay, onToolStart};
}
