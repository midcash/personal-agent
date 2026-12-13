import {
  defineExtension,
  defineTask,
  section,
  type AgentChange,
  type ConversationId,
  type Extension,
  type ModelRef,
} from '@earendil-works/pi-durable';
import {DEFAULT_TIME_ZONE, currentTimeMs, nowInDefaultZone} from '../core/calendar-time.ts';
import {AlarmFired} from '../core/documents.ts';
import {webTools, type WebToolsDeps} from '../adapters/web-tools.ts';
import type {Tracer} from '@opentelemetry/api';
import {traceTool} from '../adapters/telemetry.ts';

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

export const FOUNDATION_INSTRUCTIONS =
  '你是 ChronoMind Harness 学习规划与伴学 Agent。严格基于确定性工具与溯源资料回答，严禁编造日程或外部引用。';

export interface FoundationExtensionOptions {
  readonly offline?: boolean;
  readonly now?: () => number;
  readonly tracer?: Tracer;
  readonly webDeps?: WebToolsDeps;
}

export function createFoundationAgentChange(model: ModelRef, extension: Extension): AgentChange {
  return {
    model,
    extensions: [extension],
    thinkingLevel: 'off',
    instructions: FOUNDATION_INSTRUCTIONS,
  };
}

export function createFoundationExtension(
  onToolCall: () => void,
  options: FoundationExtensionOptions = {},
): Extension {
  const webDeps: WebToolsDeps | undefined =
    options.offline !== undefined || options.webDeps
      ? {...options.webDeps, offline: Boolean(options.offline || options.webDeps?.offline)}
      : undefined;

  const {now = currentTimeMs, tracer} = options;
  const tools = webTools(onToolCall, webDeps);
  return defineExtension({
    name: 'chronomind-foundation',
    tasks: [StudyAlarmTask],
    tools: tracer ? tools.map(tool => traceTool(tracer, tool)) : tools,
    sections: [
      section(
        'clock',
        async () =>
          `Current time (UTC+8): ${nowInDefaultZone(now())}. Default timezone is fixed ${DEFAULT_TIME_ZONE} (+08:00).`,
      ),
    ],
  });
}
