import type {ReadableSpan} from '@opentelemetry/sdk-trace';
import type {Tool} from './contracts.ts';

export function toolEvidence(spans: readonly ReadableSpan[]): Tool[] {
  return spans.filter(s => s.attributes['gen_ai.operation.name'] === 'execute_tool').map(s => ({
    name: String(s.attributes['gen_ai.tool.name']),
    error: s.attributes['error.type'] as string | undefined,
    readsNotes: !!s.attributes['chronomind.reads_notes'],
    ms: Math.round(s.duration[0] * 1e6 + s.duration[1] / 1e3) / 1000,
  }));
}
