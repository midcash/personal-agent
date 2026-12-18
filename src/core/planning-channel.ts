import type {Plan} from './planning.ts';

/** A decision on one proposal version. Each channel maps its own buttons or commands to it. */
export type PlanningDecision = {readonly proposalId: string; readonly version: number; readonly action: 'confirm' | 'reject'};

/** Channel-neutral planning input. A redelivered user action keeps its eventId. */
export type PlanningInput = {readonly eventId: string; readonly senderId: string} & (
  | {readonly kind: 'text'; readonly text: string; readonly decision?: never}
  | {readonly kind: 'decision'; readonly decision: PlanningDecision; readonly text?: never}
);

/**
 * Channel-neutral planning reply. Channels render it. None reads business state back from rendered output.
 * A proposal's reason explains why it replaces an earlier version and is empty for a first offer.
 */
export type PlanningReply =
  | {readonly kind: 'text'; readonly text: string}
  | {readonly kind: 'proposal'; readonly plan: Plan; readonly reason: string};
