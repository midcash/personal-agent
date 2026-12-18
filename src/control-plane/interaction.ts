import {z} from 'zod';
import type {Goal} from '../core/planning.ts';
import type {ControlPlaneStore} from '../adapters/sqlite-store.ts';

const KEY = 'interaction';
const id = z.string().min(1);

const InteractionSchema = z.strictObject({
  /** The planning clarification in progress, up to its last three questions. */
  goal: z.strictObject({
    messages: z.array(z.strictObject({user: z.string(), question: z.string(), at: z.number().optional()})).max(3),
    previous: z.custom<Goal>(value => typeof value === 'object' && value !== null).optional(),
    deadline: z.string().optional(),
  }).nullable(),
  /**
   * Review feedback for one business date. It survives midnight, restarts and unrelated turns until its
   * continuation is proposed or a later review starts. continueOn is the day its remaining work goes to.
   */
  review: z.strictObject({
    date: z.iso.date(), continueOn: z.iso.date(), ids: z.array(id), waiting: z.array(id),
  }).nullable(),
  /** The running event the last reply asked to extend. Only the next turn may answer it, for these versions. */
  shift: z.strictObject({eventId: id, version: z.int(), taskVersion: z.int().optional()}).nullable(),
  /** Overlap prompts awaiting an answer. They coexist with any proposal and are answered first. */
  overlaps: z.array(z.strictObject({runId: id, eventId: id})),
  /** The assistant's last unanswered question and the tasks it asked about. The next interpreted turn answers it. */
  focus: z.strictObject({question: z.string(), tasks: z.array(id)}).nullable().default(null),
});
export type Interaction = z.infer<typeof InteractionSchema>;

/** One persisted conversation state, stored with the control ledgers so a turn commits it atomically. */
export function interactionState(store: Pick<ControlPlaneStore, 'getMeta' | 'setMeta'>) {
  function read(): Interaction {
    const raw = store.getMeta(KEY);
    if (!raw) return {goal: null, review: null, shift: null, overlaps: [], focus: null};
    return InteractionSchema.parse(JSON.parse(raw));
  }
  return {
    read,
    update<T>(change: (state: Interaction) => T): T {
      const state = read();
      const result = change(state);
      store.setMeta(KEY, JSON.stringify(InteractionSchema.parse(state)));
      return result;
    },
  };
}
