import {randomUUID} from 'node:crypto';
import {fauxAssistantMessage, fauxToolCall} from '@earendil-works/pi-ai/providers/faux';
import {ROOT_CONTEXT, SpanStatusCode, trace} from '@opentelemetry/api';
import {expect, test} from 'vitest';
import {createTelemetry, recordEvaluation} from '../src/adapters/telemetry.ts';
import {createConsole} from '../src/runtime/console/routes.ts';

test('agent, model and failed tool share a trace without exporting payloads or provider errors', async () => {
  const telemetry = createTelemetry({mode: 'memory'});
  const root = telemetry.tracer.startSpan('trial');
  let step = 0;
  const app = createConsole({
    env: {}, log() {}, telemetry, parentContext: trace.setSpan(ROOT_CONTEXT, root),
    offlineResponse() {
      step++;
      if (step === 1) return fauxAssistantMessage(fauxToolCall('get_time', {}), {stopReason: 'toolUse'});
      if (step === 2) return fauxAssistantMessage(fauxToolCall('list_events', {
        start: 'private-start', end: 'private-end', includeDescriptions: true,
      }), {stopReason: 'toolUse'});
      return fauxAssistantMessage('private-answer');
    },
  });
  try {
    const url = '/api/console/sessions';
    const {id} = (await app.inject({method: 'POST', url, payload: {model: 'mock'}})).json();
    const res = await app.inject({method: 'POST', url: url + '/' + id + '/messages',
      payload: {text: 'private-request', eventId: randomUUID()}});
    expect(res.statusCode).toBe(200);
    expect(res.json().messages.at(-1).text).toBe('private-answer');
    recordEvaluation(root, {metric: 'task_success', passed: false, reason: 'tool_error'});
    recordEvaluation(root, {metric: 'private-input', passed: false, reason: 'private-provider-error'});
    root.end();
    const spans = telemetry.getFinishedSpans();
    const agent = spans.find(s => s.name === 'invoke_agent chronomind')!;
    expect(agent.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    expect(agent.attributes['gen_ai.conversation.id']).toBe(id);
    expect(agent.status.code).toBe(SpanStatusCode.OK);
    const children = spans.filter(s => s.parentSpanContext?.spanId === agent.spanContext().spanId);
    expect(children.filter(s => s.name.startsWith('chat '))).toHaveLength(3);
    const tools = children.filter(s => s.name.startsWith('execute_tool '));
    expect(tools.map(s => s.status.code)).toEqual([SpanStatusCode.OK, SpanStatusCode.ERROR]);
    expect(tools[1].attributes).toMatchObject({'error.type': 'invalid_input', 'chronomind.reads_notes': true});
    const nanos = ([sec, ns]: [number, number]) => BigInt(sec) * 1_000_000_000n + BigInt(ns);
    for (const tool of tools) {
      expect(tool.ended).toBe(true);
      expect(nanos(tool.startTime)).toBeGreaterThanOrEqual(nanos(agent.startTime));
      expect(nanos(tool.endTime)).toBeLessThanOrEqual(nanos(agent.endTime));
      expect(nanos(tool.duration)).toBe(nanos(tool.endTime) - nanos(tool.startTime));
      expect(nanos(tool.duration)).toBeGreaterThanOrEqual(0n);
    }
    expect(spans.at(-1)?.events[0]).toMatchObject({name: 'gen_ai.evaluation.result', attributes: {
      'gen_ai.evaluation.score.value': 0, 'gen_ai.evaluation.explanation': 'tool_error',
    }});
    expect(spans.at(-1)?.events[1].attributes).toMatchObject({
      'gen_ai.evaluation.name': 'unknown', 'gen_ai.evaluation.explanation': 'unknown',
    });
    for (const s of spans) {
      expect(s.spanContext().traceId).toBe(root.spanContext().traceId);
      expect(JSON.stringify([s.name, s.attributes, s.status, s.events])).not.toContain('private-');
    }
  } finally {
    await app.close();
    await telemetry.shutdown();
  }
});
