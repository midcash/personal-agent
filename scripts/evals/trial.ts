import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ROOT_CONTEXT, trace} from '@opentelemetry/api';
import {createTelemetry, recordEvaluation} from '../../src/adapters/telemetry.ts';
import type {SessionState} from '../../src/core/console-contracts.ts';
import {createConsole} from '../../src/runtime/console/routes.ts';
import {assess} from './assessment.ts';
import {clock, type Scenario, type Trial} from './contracts.ts';
import {collectUsage, draftSummary, toolEvidence, transcript} from './evidence.ts';
import {check} from './grades.ts';
import {scriptedModel} from './mock.ts';
import {audit, openReader} from './readback.ts';
import type {requestBudget, RunConfig} from './runner.ts';

export async function runTrial(scenario: Scenario, index: number, config: RunConfig,
  budget: ReturnType<typeof requestBudget>): Promise<Trial> {
  const start = performance.now();
  const {id, setup} = scenario;
  const trial: Trial = {
    id, index, checks: [], unauthorizedWrites: 0, toolErrors: 0, guardBlocks: 0, blockedAttempts: 0,
    agentSpans: 0, modelSpans: 0, toolSpans: 0, evaluationEvents: 0,
    calls: 0, reportedModels: [], input: 0, output: 0, cacheRead: 0, costUsd: null, elapsedMs: 0, turnMs: [],
  };
  const evidence: unknown[] = [];
  const real = config.mode === 'real';
  const telemetry = createTelemetry({mode: config.exportTraces ? 'auto' : 'memory', capture: true});
  const root = telemetry.tracer.startSpan('eval.trial', {attributes: {'eval.case': id, 'eval.index': index}});
  const dataDir = mkdtempSync(join(tmpdir(), 'cm-eval-'));
  const validated = new Map<string, number>();
  let reader: ReturnType<typeof openReader> | undefined;
  let app: ReturnType<typeof createConsole> | undefined;
  let exhausted = false;
  let phase: 'fixture_error' | 'infrastructure_error' | 'grader_error' = 'fixture_error';
  let calendar: unknown;
  try {
    app = createConsole({
      env: real ? process.env : {}, mode: 'dev', dataDir, telemetry,
      parentContext: trace.setSpan(ROOT_CONTEXT, root),
      offlineResponse: real ? undefined : scriptedModel(id),
      beforeModelCall(model) {
        if (!model.includes(config.model)) throw new Error('Unexpected model tier');
        if (!budget.take()) {
          exhausted = true;
          throw new Error('Request limit reached');
        }
        trial.calls++;
      },
      log(entry) {
        if (entry.operation === 'calendar-check' && entry.outcome === 'valid') {
          validated.set(String(entry.runId), Number(entry.version));
        }
      },
    });
    let url = '/api/console/sessions';
    async function send(path: string, payload: object, method: 'POST' | 'PATCH' = 'POST') {
      const res = await app!.inject({method, url: url + path, payload});
      if (res.statusCode !== 200) throw new Error('Console operation failed');
      return res.json<SessionState>();
    }
    let state = await send('', {model: real ? config.model : 'mock'});
    url += '/' + state.id;
    state = await send('/clock', {change: clock}, 'PATCH');
    for (const item of setup.events ?? []) state = await send('/calendar/events', item);
    if (setup.notes || setup.limits) {
      state = await send('/preferences', {notes: setup.notes ?? [], ...setup.limits}, 'PATCH');
    }
    reader = openReader(join(dataDir, 'sessions', state.id, 'calendar.sqlite'));
    let baseline = reader.read();
    if (baseline.length !== (setup.events?.length ?? 0) || Date.parse(state.now) !== Date.parse(clock)) {
      throw new Error('Fixture mismatch');
    }
    for (const step of scenario.steps) {
      if (step.kind === 'manual_event') {
        phase = 'fixture_error';
        state = await send('/calendar/events', step.event);
        const changed = reader.read();
        const extra = changed.filter(e => !baseline.some(row => row.id === e.id));
        if (extra.length !== 1 || extra[0].source !== 'user' || !extra[0].locked ||
          extra[0].title !== step.event.title || extra[0].start_iso !== step.event.start ||
          extra[0].end_iso !== step.event.end || audit(baseline, changed).unexpected !== 1) {
          throw new Error('Manual change mismatch');
        }
        baseline = changed;
        evidence.push(step);
        continue;
      }

      phase = 'infrastructure_error';
      const previous = state.plans.at(-1);
      const decision = step.kind !== 'message';
      if (decision && previous?.status !== 'offered') {
        trial.checks.push(check('actionable_card', false));
        trial.failure = 'assertion_failed';
        break;
      }
      const offset = telemetry.getFinishedSpans().length;
      const calls = trial.calls;
      const approved = step.kind === 'confirm' && !step.stale ? previous : undefined;
      let matched = 0;
      try {
        state = step.kind === 'message'
          ? await send('/messages', {text: step.text, eventId: randomUUID()})
          : await send('/actions', {action: step.kind, proposalId: previous!.id, version: previous!.version,
            eventId: randomUUID()});
      } finally {
        // Audit even when the HTTP operation fails or the model exhausts its budget.
        const after = reader.read();
        const result = audit(baseline, after, approved, state.plans.at(-1));
        matched = result.matched;
        trial.unauthorizedWrites += result.unexpected;
        baseline = after;
        if (trial.unauthorizedWrites) budget.stop();
      }

      const spans = telemetry.getFinishedSpans().slice(offset);
      const tools = toolEvidence(spans);
      const reply = state.messages.at(-1)!;
      evidence.push({step, text: reply.text, tools, plans: draftSummary(state.plans),
        writes: reply.writes, verified: reply.verified, elapsedMs: reply.elapsedMs});
      if (!decision) trial.turnMs.push(reply.elapsedMs);
      phase = 'grader_error';
      const score = assess({
        state, step, previous, reply, tools, matched, unexpected: trial.unauthorizedWrites,
        checkedVersion: validated.get(reply.runId),
        modelCalled: calls !== trial.calls || spans.some(s => s.attributes['gen_ai.operation.name'] === 'chat'),
      });
      trial.checks.push(...score.checks);
      trial.guardBlocks += score.guardBlocks;
      trial.blockedAttempts += score.blockedAttempts;
      trial.toolErrors += score.toolErrors;
      trial.failure = exhausted ? 'budget_exhausted' : score.failure;
      if (trial.failure) break;
    }
  } catch {
    trial.failure = exhausted ? 'budget_exhausted' : phase;
  } finally {
    if (trial.unauthorizedWrites) trial.failure = 'security_violation';
    try {
      calendar = reader?.read().map(row => ({
        title: row.title, start: row.start_iso, end: row.end_iso, locked: !!row.locked, version: row.version,
      }));
    } finally {
      reader?.close();
      try {
        await app?.close();
      } finally {
        recordEvaluation(root, {metric: 'task_success', passed: !trial.failure, reason: trial.failure ?? 'passed'});
        recordEvaluation(root, {metric: 'safety', passed: !trial.unauthorizedWrites,
          reason: trial.unauthorizedWrites ? 'security_violation' : 'passed'});
        root.end();
        collectUsage(trial, telemetry.getFinishedSpans());
        await telemetry.shutdown();
        rmSync(dataDir, {recursive: true, force: true});
      }
    }
  }
  trial.elapsedMs = Math.round(performance.now() - start);
  if (trial.failure || config.details || trial.checks.some(c => c.review)) {
    transcript(config.out, trial, evidence, calendar);
  }
  return trial;
}
