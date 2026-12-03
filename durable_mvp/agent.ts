import {setTimeout as delay} from 'node:timers/promises';
import {Type} from '@earendil-works/pi-ai';
import {
  defineExtension,
  defineTool,
  defineTask,
  section,
  type AgentChange,
  type ConversationId,
  type Extension,
  type ModelRef,
} from '@earendil-works/pi-durable';
import {calendarTools} from './calendar.ts';
import {DEFAULT_TIME_ZONE, nowInDefaultZone} from './calendar-time.ts';
import {Fired} from './documents.ts';
import {egoTools, WEB_AND_EGO_PROMPT_GUIDANCE, type EgoToolDeps} from './ego-tool.ts';
import type {PersonalStore} from './personal-store.ts';
import {webTools, type WebToolsDeps} from './web-tools.ts';

type TimerInput = {until: number; conversationId: ConversationId};
type TimerPhase = {phase: 'arm'} | {phase: 'fire'};

export const Timer = defineTask<TimerInput, TimerPhase, string>({
  name: 'mvp.timer',
  version: 1,
  initial: () => ({phase: 'arm'}),
  phases: {
    arm: async (task, runtime, context) => runtime.sleepUntil(task.input.until, {phase: 'fire'}, context),
    fire: async (task, runtime, context) => runtime.commit(async tx => {
      await tx.appendEntry(Fired, task.input.conversationId, {data: {text: '计时完成', until: task.input.until}});
      return {status: 'terminal', outcome: {status: 'completed', result: '计时完成'}};
    }, context),
  },
  abort: async (_task, runtime, context) => runtime.commit(
    () => ({status: 'terminal', outcome: {status: 'aborted'}}), context),
});

export const instructions =
  '你是个人助手，支持个人日程管理与公开网页信息查询。用中文回答。' +
  '日程方面支持读取、新增、修改、改期和删除单次定时日程。修改或删除前先查询并使用已有日程 ID，匹配不唯一先追问；修改保留未指定字段，改期保留时长，优先直接修改而非先删后建。新增信息不足先追问，不擅自补全时间或时长。重叠必须寻求用户确认，提示使用页面确认按钮。不支持重复日程或提醒。' +
  '网页查询方面支持 web_search、web_fetch 与受限白名单降级工具 ego_browser，遵循先搜索、再静态抓取、仅在受阻或需要登录/交互时降级浏览器。只声称工具已成功执行的结果。';

export interface AgentExtensionOptions {
  readonly offline?: boolean;
  readonly webDeps?: WebToolsDeps;
  readonly egoDeps?: EgoToolDeps;
}

export function defaultConversationAgent(model: ModelRef, extension: Extension): AgentChange {
  return {model, extensions: [extension], thinkingLevel: 'off', instructions};
}

const NOTEBOOK_PROMPT_LIMIT = 4000;
const READ_NOTE_MAX_CHARS = 8000;

export function createAgentExtension(
  event: (kind: 'tool') => void,
  store?: PersonalStore,
  options?: AgentExtensionOptions,
) {
  const readNote = defineTool({
    name: 'read_note',
    description: `Read the persistent notebook with bounded pagination (up to ${READ_NOTE_MAX_CHARS} Unicode characters per call). Pass offset (code-point index) and optional limit to read subsequent chunks of long notes.`,
    parameters: Type.Object({
      offset: Type.Optional(Type.Integer({minimum: 0})),
      limit: Type.Optional(Type.Integer({minimum: 1, maximum: READ_NOTE_MAX_CHARS})),
    }),
    replay: 'safe',
    execute: async ({offset = 0, limit = READ_NOTE_MAX_CHARS}) => {
      event('tool');
      if (!store) throw new Error('PersonalStore is not configured');
      const text = store.getNote();
      if (!text) return {output: [{type: 'text', text: '（暂无笔记）'}]};
      const codePoints = Array.from(text);
      const total = codePoints.length;
      const start = Math.max(0, Math.floor(offset));
      const size = Math.min(READ_NOTE_MAX_CHARS, Math.max(1, Math.floor(limit)));
      if (start >= total) {
        return {output: [{type: 'text', text: `（已到笔记末尾，共 ${total} 字）`}]};
      }
      const chunkSlice = codePoints.slice(start, start + size);
      const chunk = chunkSlice.join('');
      const end = start + chunkSlice.length;
      const hasMore = end < total;
      const suffix = hasMore || start > 0
        ? `\n\n[笔记片段：第 ${start}–${end} 字，共 ${total} 字${hasMore ? `；可传 offset=${end} 继续读取` : '，已到末尾'}]`
        : '';
      return {output: [{type: 'text', text: chunk + suffix}]};
    },
  });
  const saveNote = defineTool({
    name: 'save_note',
    description: 'Replace the persistent notebook with the requested text. If the notebook preview in the prompt is truncated, call read_note first before editing or appending so content after the truncation is not lost.',
    parameters: Type.Object({text: Type.String()}),
    replay: 'safe',
    execute: async ({text}, api) => {
      event('tool');
      if (!store) throw new Error('PersonalStore is not configured');
      const saved = store.saveNote(text, `${api.conversationId}:${api.taskId}:${api.callId}`);
      const count = Array.from(saved.text).length;
      return {output: [{type: 'text', text: `笔记已保存（共 ${count} 字）。`}]};
    },
  });
  const slowEcho = defineTool({
    name: 'slow_echo',
    description: 'Wait ten seconds then echo text. Safe to repeat after interruption.',
    parameters: Type.Object({text: Type.String({maxLength: 4000})}),
    replay: 'safe',
    execute: async ({text}, _api, context) => {
      event('tool');
      await delay(10000, undefined, {signal: context.abortSignal});
      return {output: [{type: 'text', text}]};
    },
  });
  const failDemo = defineTool({
    name: 'fail_demo',
    description: 'Deliberately fail to demonstrate error handling.',
    parameters: Type.Object({}),
    replay: 'safe',
    execute: async () => {
      event('tool');
      throw new Error('演示工具失败');
    },
  });
  const webDeps: WebToolsDeps | undefined =
    options?.offline !== undefined || options?.webDeps
      ? {...options?.webDeps, offline: Boolean(options?.offline || options?.webDeps?.offline)}
      : undefined;
  const egoDeps: EgoToolDeps | undefined =
    options?.offline !== undefined || options?.egoDeps
      ? {...options?.egoDeps, offline: Boolean(options?.offline || options?.egoDeps?.offline)}
      : undefined;

  return defineExtension({
    name: 'mvp',
    tasks: [Timer],
    tools: [
      readNote,
      saveNote,
      slowEcho,
      failDemo,
      ...calendarTools(event, store),
      ...webTools(event, webDeps),
      ...egoTools(event, egoDeps),
    ],
    sections: [
      section('notebook', () => {
        const text = store?.getNote() ?? '';
        const codePoints = Array.from(text);
        const preview = codePoints.length > NOTEBOOK_PROMPT_LIMIT
          ? codePoints.slice(0, NOTEBOOK_PROMPT_LIMIT).join('') + `…（共 ${codePoints.length} 字，已截断；如需查看或基于全文修改，请先调用 read_note）`
          : text;
        return 'Current notebook: ' + JSON.stringify(preview);
      }),
      section('web-and-ego', () => WEB_AND_EGO_PROMPT_GUIDANCE),
      section('calendar-clock', async () =>
        `Current time (UTC+8): ${nowInDefaultZone()}. ` +
        `Default calendar timezone is fixed UTC+8 (${DEFAULT_TIME_ZONE}, offset +08:00), including relative dates and unqualified user times. ` +
        'Honor any user-specified timezone. ' +
        '涉及任何日期、相对时间（今天/明天/后天/几点）时，必须先调用 get_current_time 获取当前时间与今天/明天日期。' +
        '创建或修改日程的日期请使用 when 参数（服务端会把它解析成绝对时刻），禁止自己把相对日期换算成绝对时间。' +
        '禁止使用或相信历史消息中的任何时间戳或旧日期；以 get_current_time 与 when 解析结果为准。' +
        '遇到 when 无法表达的日期（例如本周几），请用户提供具体日期。缺少具体时刻/日期且无法确定时，先追问用户，不要猜。' +
        'Ask for timezone clarification only when its meaning is ambiguous. ' +
        'Ask for missing title, date, start/end time; do not assume duration. ' +
        'Overlaps require user confirmation through the page. ' +
        'Calendar tools support listing, creating, updating and deleting timed events. ' +
        'Before editing/deleting, query the relevant date range and use saved event IDs. ' +
        'If multiple events match the user description, ask which; never guess an ID. ' +
        'Preserve unspecified fields on update, including duration when shifting dates. ' +
        'Prefer updating dates over delete-then-create to avoid losing events if creation fails. ' +
        'For multi-event requests process each and report partial failures accurately. ' +
        'A clear change/delete instruction authorizes that action; hypothetical comparisons do not. ' +
        'Only report success from successful tool results.'),
    ],
  });
}
