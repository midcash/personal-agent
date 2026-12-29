import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {join} from 'node:path';
import type {Context} from '@opentelemetry/api';
import type {ModelOptions} from '../../adapters/models.ts';
import type {TelemetryRuntime} from '../../adapters/telemetry.ts';
import type {z} from 'zod';
import {consoleCalendar} from '../../adapters/console-calendar.ts';
import type {ConsoleStore} from '../../adapters/console-store.ts';
import {planningFixture} from '../../adapters/console-model.ts';
import type {CreateUserEventInput, UpdateUserEventInput} from '../../adapters/local-calendar.ts';
import {openControlPlaneStore} from '../../adapters/sqlite-store.ts';
import {instant, nowInDefaultZone} from '../../core/calendar-time.ts';
import type {
  Agenda,
  ConsoleMode,
  Decision,
  Exchange,
  ModelMode,
  SessionState,
  Summary,
} from '../../core/console-contracts.ts';
import {DEFAULT_HARD_PREFERENCES, HardPreferencesSchema, SoftStyleMemorySchema} from '../../core/schemas.ts';
import {bindCalendarActions} from '../../control-plane/calendar-write.ts';
import {createPlanningSession} from '../../control-plane/planning-session.ts';
import {startChronoMindHost, type ChronoMindHost} from '../host.ts';
import {initialTime, type Scenario} from './scenarios.ts';
import {createSessionObservability} from './session-observability.ts';
import {buildExchange, projectAgenda, projectSessionState, projectSummary} from './session-view.ts';

export type Settings = {
  env: Record<string, string | undefined>;
  log: (record: Record<string, unknown>) => void;
  mode?: ConsoleMode;
  dataDir?: string;
  diagnostics?: boolean;
  exportTraces?: boolean;
  beforeModelCall?: (model: string) => void;
  onRequestOutcome?: ModelOptions['onRequestOutcome'];
  offlineResponse?: ModelOptions['offlineResponse'];
  telemetry?: TelemetryRuntime;
  parentContext?: Context;
};

export class ConsoleError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface OpenSessionOptions {
  readonly id?: string;
  readonly mode: ConsoleMode;
  readonly model: ModelMode;
  readonly dataDir: string;
  readonly consoleStore: ConsoleStore;
  readonly settings: Settings;
  readonly scenario?: z.infer<typeof Scenario>;
  readonly clockMs?: number;
  readonly updatedAt?: string;
}

const MODEL_UNAVAILABLE_MESSAGE =
  '模型配置不可用（缺少密钥或模型无效），本地日历仍可正常管理，修复配置或切换模型后可继续对话。';

function isModelConfigError(message: string): boolean {
  return /^(Missing DEEPSEEK_API_KEY|DEEPSEEK_(FAST|STRONG)_MODEL=)/.test(message);
}

export async function openSession(options: OpenSessionOptions) {
  const {mode, settings, consoleStore, scenario} = options;
  let model = options.model;
  const id = options.id ?? randomUUID();
  const sessionDir = join(options.dataDir, 'sessions', id);
  mkdirSync(sessionDir, {recursive: true});

  // Personal mode always uses the real clock; dev mode can hold a persisted simulated clock.
  const clock: {ms?: number} = {
    ms: mode === 'dev' ? (options.clockMs ?? (scenario ? instant(initialTime) : Date.now())) : undefined,
  };
  const currentNowMs = () => (clock.ms !== undefined ? clock.ms : Date.now());

  // Always open local calendar and shared control-plane store first, decoupled from LLM host startup.
  const simulator = consoleCalendar(join(sessionDir, 'calendar.sqlite'), currentNowMs);
  const store = openControlPlaneStore(join(sessionDir, 'control-plane.sqlite'), {now: currentNowMs});

  let activeHost: ChronoMindHost | undefined;
  let modelError: string | undefined;
  const observability = createSessionObservability({
    sessionId: id,
    initialReplayCount: store.readReplay().length,
    log: record => settings.log(record),
    parentContext: settings.parentContext,
    sharedTelemetry: settings.telemetry,
  });
  const session = createPlanningSession({
    store,
    calendar: simulator.ports.reader,
    createActions: bindCalendarActions(simulator.ports),
    now: currentNowMs,
    onReplay: observability.onReplay,
    onToolStart(name, readsNotes) {
      return observability.onToolStart(activeHost?.telemetry.tracer, name, readsNotes);
    },
  });

  async function startModelRuntime(targetModel: ModelMode) {
    const hostMode = targetModel === 'mock' ? 'offline' : 'deepseek';
    const hostDir = join(sessionDir, hostMode === 'offline' ? 'host-offline' : 'host-deepseek');
    const host = await startChronoMindHost(
      {mode: hostMode, port: 0, data: hostDir},
      {
        env: settings.env,
        now: currentNowMs,
        telemetryMode: settings.exportTraces && targetModel !== 'mock' ? 'auto' : 'memory',
        telemetry: settings.telemetry,
        blockNetworkInOffline: true,
        modelOptions: {
          offlineResponse: settings.offlineResponse ?? planningFixture,
          beforeModelCall: targetModel === 'mock' ? undefined : settings.beforeModelCall,
          onRequestOutcome: settings.onRequestOutcome,
          boundedPlanning: true,
          parentContext: observability.currentParentContext,
        },
      },
    );
    return host;
  }

  async function release(removeFiles = false) {
    try {
      await activeHost?.close();
    } finally {
      store.close();
      simulator.close();
      if (removeFiles) await rm(sessionDir, {recursive: true, force: true});
    }
  }

  const allowDegrade = Boolean(options.id) || mode === 'personal';
  try {
    activeHost = await startModelRuntime(model);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    settings.log({operation: 'session_start_failed', sessionId: id, error: message, degraded: allowDegrade});
    if (allowDegrade) {
      modelError = MODEL_UNAVAILABLE_MESSAGE;
    } else {
      await release(!options.id).catch(cleanup =>
        settings.log({operation: 'session_cleanup_failed', error: String(cleanup)}),
      );
      if (isModelConfigError(message)) {
        throw new ConsoleError('无法启动模型，请核对本机模型配置。', 503);
      }
      throw error;
    }
  }

  const calendar = simulator.actual;
  const now = () => nowInDefaultZone(currentNowMs());

  let lastEvent: {input: string | Decision; eventId: string} | undefined;
  let lastConfirmation: Decision | undefined;
  const messages: Exchange[] = [];
  const runs = new Map<string, {summary: Exchange; offset: number; count: number; traceId: string}>();
  for (const record of consoleStore.listMessages(id)) {
    messages.push(record.summary);
    runs.set(record.summary.runId, record);
  }
  let updated = options.updatedAt ?? nowInDefaultZone();
  let closed = false;
  let queue = Promise.resolve();

  function persistMeta() {
    consoleStore.saveSession({
      id,
      model,
      scenario,
      clockMs: clock.ms,
      updatedAt: updated,
    });
  }
  persistMeta();

  function serial<T>(fn: () => Promise<T> | T) {
    const task = queue.then(() => {
      if (closed) throw new ConsoleError('会话已关闭', 410);
      return fn();
    });
    queue = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  function summary(): Summary {
    return projectSummary({
      id, model, updated, mode,
      firstUserMessage: messages[0]?.user,
      latestPlan: store.latestPlan(),
    });
  }

  function agenda(): Agenda {
    return projectAgenda(calendar.listEvents(), calendar.listDeletedEvents());
  }

  function snapshot(overlaps?: string[]): SessionState {
    const events = agenda();
    const plans = store.listPlans();
    return projectSessionState({
      summary: summary(),
      agenda: events,
      mode,
      now: now(),
      scenario,
      fault: simulator.fault,
      messages,
      plans,
      preferences: store.getHardPreferences(),
      soft: store.getSoftStyleMemory().notes,
      modelError,
      overlaps,
    });
  }

  function touch() {
    updated = nowInDefaultZone();
    persistMeta();
  }

  async function deliver(input: string | Decision, eventId: string) {
    if (!activeHost && typeof input === 'string') {
      throw new ConsoleError(modelError ?? MODEL_UNAVAILABLE_MESSAGE, 503);
    }
    const host = activeHost;
    const kind = typeof input === 'string' ? 'text' : 'decision';
    const runId = randomUUID();
    const turn = observability.beginTurn({runId, kind, model, host});
    const {entries, traceId, offset} = turn;
    try {
      const reply = await session.receive(
        input,
        eventId,
        host && {
          harness: host.harness,
          agentRuntime: host.agentRuntime,
          mode: host.mode,
          model: model === 'pro' ? host.strongModel : host.fastModel,
        },
      );
      const plan = store.latestPlan();
      const result = buildExchange({runId, input, reply, entries, elapsedMs: turn.elapsedMs()});
      const record = {summary: result, traceId, offset, count: entries.length};
      if (reply) {
        messages.push(result);
        consoleStore.appendMessage(id, record);
        lastEvent = {input, eventId};
        if (typeof input !== 'string' && input.action === 'confirm' && entries.some(e => e.operation === 'confirm')) {
          lastConfirmation = input;
        }
      }
      runs.set(runId, record);
      turn.markResult(result, plan);
      touch();
      turn.logComplete(result, plan);
      return result;
    } catch (error) {
      turn.markError();
      throw error;
    } finally {
      turn.end();
    }
  }

  async function switchModel(next: ModelMode) {
    const crossing = (next === 'mock') !== (model === 'mock');
    if (mode === 'dev' && crossing) {
      throw new ConsoleError('切换离线与真实模型需要新建会话');
    }
    const previousModel = model;
    const needsHostSwap = crossing || !activeHost;
    if (needsHostSwap) {
      let nextRuntime: Awaited<ReturnType<typeof startModelRuntime>>;
      try {
        nextRuntime = await startModelRuntime(next);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        settings.log({operation: 'model_switch_failed', sessionId: id, target: next, error: message});
        if (isModelConfigError(message)) {
          throw new ConsoleError('无法启动模型，请核对本机模型配置。', 503);
        }
        throw new ConsoleError('切换模型失败，请检查本地配置。', 503);
      }
      const oldHost = activeHost;
      model = next;
      activeHost = nextRuntime;
      modelError = undefined;
      try {
        await oldHost?.close();
      } catch (cleanup) {
        settings.log({operation: 'old_host_cleanup_failed', sessionId: id, error: String(cleanup)});
      }
    } else {
      model = next;
    }
    if (model !== previousModel || !modelError) touch();
  }

  return {
    id,
    summary,
    snapshot,
    serial,
    deliver,
    agenda,
    getEvent: calendar.getEvent,
    scenario,
    latest: store.latestPlan,
    arm: simulator.arm,
    runIds: () => [...runs.keys()],
    createEvent(input: CreateUserEventInput) {
      const result = calendar.createUserEvent(input);
      touch();
      return result;
    },
    updateEvent(eventId: string, patch: UpdateUserEventInput) {
      const result = calendar.updateUserEvent(eventId, patch);
      touch();
      return result;
    },
    deleteEvent(eventId: string, expectedVersion?: number) {
      const result = calendar.softDeleteEvent(eventId, expectedVersion);
      touch();
      return result;
    },
    restoreEvent(eventId: string, expectedVersion?: number) {
      const result = calendar.restoreEvent(eventId, expectedVersion);
      touch();
      return result;
    },
    diagnosticRun(runId: string) {
      const result = runs.get(runId);
      if (!result) throw new ConsoleError('执行记录不存在', 404);
      const {user: _user, text: _text, ...safe} = result.summary;
      return {sessionId: id, ...safe, traceId: result.traceId, entries: store.readReplay(result.offset, result.count)};
    },
    async replay(kind: 'repeat' | 'old' | 'duplicate') {
      if (kind === 'repeat' && lastEvent) return deliver(lastEvent.input, lastEvent.eventId);
      if (kind === 'duplicate' && lastConfirmation) return deliver(lastConfirmation, randomUUID());
      const old = store.listPlans().find(p => p.status === 'invalid');
      if (kind === 'old' && old)
        return deliver({proposalId: old.id, version: old.version, action: 'confirm'}, randomUUID());
      throw new ConsoleError('当前会话还没有对应的历史操作');
    },
    setTime(change: number | string) {
      let value: number;
      try {
        value =
          typeof change === 'number'
            ? currentNowMs() + change * 60_000
            : change === 'expired'
              ? instant(store.latestPlan()?.deadline ?? store.latestPlan()?.changes[0]?.start) + 60_000
              : instant(change);
        const date = nowInDefaultZone(value);
        if (date < '1900' || date >= '2200') throw new Error();
      } catch {
        throw new ConsoleError('请检查模拟时间或先创建提案');
      }
      clock.ms = value;
      touch();
    },
    preferences(patch: object, notes: string[]) {
      const soft = SoftStyleMemorySchema.parse({notes, updatedAt: now()});
      if (Object.keys(patch).length) {
        const existing = store.getHardPreferences();
        if (!existing && mode !== 'dev') throw new ConsoleError('新用户只支持保存个人偏好备注。');
        store.saveHardPreferences(HardPreferencesSchema.parse({...(existing ?? DEFAULT_HARD_PREFERENCES), ...patch}));
      }
      store.saveSoftStyleMemory(soft);
      touch();
    },
    switchModel,
    async close(closeOptions: {removeFiles?: boolean} = {}) {
      closed = true;
      await queue;
      await release(closeOptions.removeFiles);
    },
  };
}
export type ConsoleSession = Awaited<ReturnType<typeof openSession>>;
