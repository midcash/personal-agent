import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import type {Harness, ModelRef} from '@earendil-works/pi-durable';

export type Usage = {model: string; input: number; output: number};

/**
 * One fresh, tool-free turn that returns the model's JSON reply. The model can only propose data;
 * the caller validates it with a schema and the server decides every effect.
 */
export async function jsonTurn(harness: Harness, model: ModelRef, instructions: string, input: unknown,
  onUsage: (usage: Usage) => void): Promise<unknown> {
  const conversation = await harness.createConversation({
    ownership: {kind: 'ownerless'},
    agent: {model, instructions, tools: [], extensions: [], thinkingLevel: 'off'},
  }, ctx);
  const submission = await conversation.submit({type: 'input', content: JSON.stringify(input)}, ctx);
  const outcome = await submission.wait(ctx);
  const reply = (await conversation.context(ctx)).messages.findLast(m => m.role === 'assistant');
  if (outcome.status !== 'done' || !reply || reply.stopReason !== 'stop') throw new Error('Model turn failed');
  const {usage} = reply;
  onUsage({model: reply.model, input: usage.input + usage.cacheRead + usage.cacheWrite, output: usage.output});
  const text = reply.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
  return JSON.parse(text.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'));
}
