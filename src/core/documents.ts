import {defineDoc, defineEntry, type ModelRef, type TaskId} from '@earendil-works/pi-durable';

export const SessionAlarms = defineDoc<{items: {id: TaskId<string>; taskKey: string; until: number}[]}>({
  kind: 'chronomind.session-alarms',
  version: 1,
  scope: 'session',
  initial: () => ({items: []}),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

export const ConversationMeta = defineDoc<{title: string; studyTaskId: string | null; createdAt: string}>({
  kind: 'chronomind.conversation-meta',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({title: '', studyTaskId: null, createdAt: ''}),
  checkpointWhen: () => true,
});

export const ModelChanged = defineEntry<{
  from: ModelRef | null;
  to: ModelRef;
  reason: 'startup' | 'tier-switch' | 'user';
  changedAt: string;
}>('chronomind.model-changed');

export const AlarmFired = defineEntry<{
  taskKey: string;
  until: number;
  firedAt: string;
}>('chronomind.alarm-fired');
