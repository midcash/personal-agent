import {
  defineExtension,
  defineTask,
  section,
  type ConversationId,
  type Extension,
} from '@earendil-works/pi-durable';
import {DEFAULT_TIME_ZONE, currentTimeMs, nowInDefaultZone} from '../core/calendar-time.ts';
import {AlarmFired} from '../core/documents.ts';

type AlarmInput = {taskKey: string; until: number; conversationId: ConversationId};
type AlarmPhase = {phase: 'arm'} | {phase: 'fire'};

/** Durable wake-up primitive built on pi-durable sleepUntil. */
export const StudyAlarmTask = defineTask<AlarmInput, AlarmPhase, string>({
  name: 'chronomind.alarm',
  version: 1,
  initial: () => ({phase: 'arm'}),
  phases: {
    arm: async (task, runtime, context) => runtime.sleepUntil(task.input.until, {phase: 'fire'}, context),
    fire: async (task, runtime, context) =>
      runtime.commit(async tx => {
        await tx.appendEntry(AlarmFired, task.input.conversationId, {
          data: {
            taskKey: task.input.taskKey,
            until: task.input.until,
            firedAt: nowInDefaultZone(runtime.now()),
          },
        });
        return {status: 'terminal', outcome: {status: 'completed', result: `alarm:${task.input.taskKey}`}};
      }, context),
  },
  abort: async (_task, runtime, context) =>
    runtime.commit(() => ({status: 'terminal', outcome: {status: 'aborted'}}), context),
});

export interface FoundationExtensionOptions {
  readonly now?: () => number;
}

/** Durable alarms and the business clock. The extension registers no tools. */
export function createFoundationExtension(options: FoundationExtensionOptions = {}): Extension {
  const {now = currentTimeMs} = options;
  return defineExtension({
    name: 'chronomind-foundation',
    tasks: [StudyAlarmTask],
    sections: [
      section(
        'clock',
        async () =>
          `Current time (UTC+8): ${nowInDefaultZone(now())}. Default timezone is fixed ${DEFAULT_TIME_ZONE} (+08:00).`,
      ),
    ],
  });
}
