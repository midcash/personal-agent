import {mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {ReadableSpan} from '@opentelemetry/sdk-trace';
import type {Proposal} from '../../src/core/console-contracts.ts';
import type {Tool, Trial} from './contracts.ts';

export function toolEvidence(spans: readonly ReadableSpan[]): Tool[] {
  return spans.filter(s => s.attributes['gen_ai.operation.name'] === 'execute_tool').map(s => ({
    name: String(s.attributes['gen_ai.tool.name']),
    error: s.attributes['error.type'] as string | undefined,
    readsNotes: !!s.attributes['chronomind.reads_notes'],
    ms: Math.round(s.duration[0] * 1e6 + s.duration[1] / 1e3) / 1000,
  }));
}

export function collectUsage(trial: Trial, spans: readonly ReadableSpan[]) {
  const count = (operation: string) => spans.filter(s => s.attributes['gen_ai.operation.name'] === operation);
  const chats = count('chat');
  trial.agentSpans = count('invoke_agent').length;
  trial.modelSpans = chats.length;
  trial.toolSpans = count('execute_tool').length;
  trial.evaluationEvents = spans.flatMap(s => s.events).filter(e => e.name === 'gen_ai.evaluation.result').length;
  trial.reportedModels = [...new Set(chats.map(s => s.attributes['gen_ai.response.model'])
    .filter((s): s is string => typeof s === 'string'))];
  let cost = 0;
  for (const {attributes: a} of chats) {
    trial.input += Number(a['gen_ai.usage.input_tokens'] ?? 0);
    trial.output += Number(a['gen_ai.usage.output_tokens'] ?? 0);
    trial.cacheRead += Number(a['gen_ai.usage.cache_read.input_tokens'] ?? 0);
    cost += Number(a['chronomind.cost_usd']);
  }
  if (trial.calls > 0 && chats.length === trial.calls && Number.isFinite(cost) && cost > 0) trial.costUsd = cost;
}

export const draftSummary = (plans: Proposal[]) => plans.map(({status, version, changes}) => ({
  status, version, changes: changes.map(({kind, title, start, end}) => ({kind, title, start, end})),
}));

// Only synthetic fixtures and selected output fields. Never serialize raw errors, environment or tool arguments.
export function transcript(out: string, trial: Trial, steps: unknown[], calendar: unknown) {
  const dir = join(out, 'transcripts');
  mkdirSync(dir, {recursive: true});
  const secret = process.env.DEEPSEEK_API_KEY?.trim();
  const data = JSON.stringify({trial, steps, calendar}, (_key, value) => {
    if (typeof value !== 'string') return value;
    const clean = secret ? value.replaceAll(secret, '[redacted]') : value;
    return clean.replace(/(?:sk-|Bearer\s+)[\w.-]+|https?:\/\/\S+|[\w.+-]+@[\w.-]+|\b[0-9a-f-]{32,36}\b/gi, '[redacted]');
  }, 2);
  writeFileSync(join(dir, trial.id + '-trial-' + trial.index + '.json'), data + '\n', {flag: 'wx'});
}
