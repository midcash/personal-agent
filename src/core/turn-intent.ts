import {z} from 'zod';
import type {LocalTask, ParallelFit, TaskChange} from './console-contracts.ts';

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const minutes = z.int().min(0).max(1440);
const sentence = z.string().trim().min(1).max(200);
const taskRef = z.string().regex(/^t\d+$/);
const eventRef = z.string().regex(/^e\d+$/);
// Models often write null for a field they leave out. Read it as absent.
const maybe = <T extends z.ZodType>(schema: T) => schema.nullish().transform(value => value ?? undefined);
const hostKinds = ['seated', 'walking', 'other'] as const satisfies readonly ParallelFit['host'][];
const activityKinds = ['listening', 'reading', 'other'] as const satisfies readonly ParallelFit['activity'][];
const simple = <K extends string>(kind: K) => z.strictObject({kind: z.literal(kind)});

/**
 * The model's reading of one chat message. It may only name existing references, enums, whole minutes,
 * clock times and quotes from the message. The server resolves dates and checks every effect.
 */
export const TurnIntentSchema = z.discriminatedUnion('kind', [
  // A goal reading carries no data: the goal agent reads the message itself. Fields the model adds are dropped.
  z.object({kind: z.literal('goal')}).strip(), simple('continue'), simple('keep'), simple('overlap'), simple('review'), simple('delete'),
  simple('confirm'),
  z.strictObject({kind: z.literal('task'), title: z.string().trim().min(1).max(100)}),
  z.strictObject({
    kind: z.literal('progress'),
    items: z.array(z.strictObject({
      task: taskRef, quote: sentence,
      progress: maybe(z.enum(['done', 'partial', 'not-started', 'unknown'])),
      actualMinutes: maybe(minutes), remainingMinutes: maybe(minutes),
      remainingWork: maybe(z.string().trim().min(1).max(60)),
    })).max(20),
    ask: maybe(z.strictObject({question: sentence, tasks: z.array(taskRef).max(20)})),
  }),
  z.strictObject({
    kind: z.literal('shift'), event: maybe(eventRef), minutes: maybe(z.int().min(1).max(1440)), until: maybe(clock),
    day: maybe(z.enum(['今天', '明天', '后天'])), time: maybe(clock),
  }),
  z.strictObject({
    kind: z.literal('parallel'), host: eventRef, task: maybe(taskRef), activity: maybe(z.string().trim().min(1).max(60)),
    hostKind: z.enum(hostKinds), activityKind: z.enum(activityKinds), minutes: maybe(z.int().min(1).max(1440)),
  }),
  z.strictObject({kind: z.literal('extra'), text: z.string().trim().min(1).max(120)}),
  z.strictObject({kind: z.literal('ask'), question: sentence}),
]);
export type TurnIntent = z.infer<typeof TurnIntentSchema>;

/** What the model sees for one message. References are short, per-turn aliases of task and event IDs. */
export type TurnInput = {
  text: string;
  now: string;
  /** The assistant's last unanswered question. */
  focus: string | null;
  /** The open planning clarification, if any. */
  planning: string | null;
  review: {date: string; continueOn: string} | null;
  waiting: string[];
  proposal: {kind: 'adjustment'; tasks: string[]} | {kind: 'plan'; goal: string} | null;
  overlap: boolean;
  tasks: {
    ref: string; title: string; progress: LocalTask['progress'];
    actualMinutes?: number; remainingMinutes?: number; pending: boolean;
  }[];
  events: {ref: string; title: string; start: string; end: string; task: string | null; locked: boolean; parallel: boolean}[];
};

type Patch = Pick<TaskChange, 'progress' | 'actualMinutes' | 'remainingMinutes' | 'remainingWork'>;
export type ProgressClaim = {task: LocalTask; quote: string} & Pick<TaskChange, 'progress' | 'remainingWork'> & {
  actualMinutes?: number; remainingMinutes?: number;
};
export type ProgressCheck = {changes: (Patch & {id: string; version: number; title: string})[]; question?: string; clarifyIds?: string[]};

const plain = (text: string) => text.replace(/\s+/g, '').toLowerCase();
const fields = ['progress', 'actualMinutes', 'remainingMinutes', 'remainingWork'] as const;

/**
 * Record only claims quoted from the message. A contradiction, an open question or reopening finished work
 * asks first, unless the last question was about that task. Recording progress never changes the calendar.
 */
export function checkProgress(text: string, claims: readonly ProgressClaim[],
  ask?: {question: string; tasks: readonly LocalTask[]}, reopenable: readonly string[] = []): ProgressCheck {
  const source = plain(text);
  const questions = new Set<string>();
  const unclear = new Map(ask?.tasks.map(task => [task.id, task]));
  if (ask) questions.add(ask.question);
  const doubt = (task: LocalTask, question: string) => {
    unclear.set(task.id, task);
    questions.add(question);
  };
  const merged = new Map<string, {task: LocalTask; patch: Patch}>();
  // A field that quoted claims give different values for is a contradiction. Ask, and record neither value.
  const contested = new Map<string, Set<(typeof fields)[number]>>();
  for (const {task, quote, ...claim} of claims) {
    if (!source.includes(plain(quote))) {
      doubt(task, '请说明「' + task.title + '」的进度或剩余时长。');
      continue;
    }
    const patch: Patch = {};
    for (const key of fields) if (claim[key] !== undefined) Object.assign(patch, {[key]: claim[key]});
    if (patch.remainingWork && !source.includes(plain(patch.remainingWork))) delete patch.remainingWork;
    const old = merged.get(task.id)?.patch ?? {};
    const clash = fields.filter(key => old[key] !== undefined && patch[key] !== undefined && old[key] !== patch[key]);
    if (clash.length) {
      doubt(task, '请核对「' + task.title + '」的最新进度和剩余工作量。');
      contested.set(task.id, new Set([...contested.get(task.id) ?? [], ...clash]));
    }
    merged.set(task.id, {task, patch: {...patch, ...old}});
  }
  const changes: ProgressCheck['changes'] = [];
  for (const {task, patch} of merged.values()) {
    for (const key of contested.get(task.id) ?? []) delete patch[key];
    if (unclear.has(task.id)) {
      if (task.progress === 'done') continue;
      // An open question never completes the task or leaves an old estimate to drive a continuation.
      if (patch.progress === 'done') delete patch.progress;
      delete patch.remainingWork;
      if (task.remainingMinutes !== undefined || patch.remainingMinutes !== undefined) patch.remainingMinutes = null;
    }
    if (patch.progress === 'done') {
      if (patch.remainingMinutes) {
        doubt(task, '请核对「' + task.title + '」的最新进度和剩余工作量。');
        continue;
      }
      patch.remainingMinutes = 0;
    }
    if (patch.progress === 'not-started' && (patch.actualMinutes ?? 0) > 0) {
      doubt(task, '你提到「' + task.title + '」还没开始，实际投入对应哪项任务？');
      continue;
    }
    const reopens = task.progress === 'done' && !unclear.has(task.id) &&
      (patch.progress ? patch.progress !== 'done' : (patch.remainingMinutes ?? 0) > 0);
    if (reopens && !reopenable.includes(task.id)) {
      doubt(task, '「' + task.title + '」之前已完成，现在需要继续吗？');
      continue;
    }
    if (!patch.progress && (patch.remainingMinutes ?? 0) > 0 && ((patch.actualMinutes ?? 0) > 0 || reopens)) {
      patch.progress = 'partial';
    }
    if (reopens && patch.remainingMinutes === undefined) patch.remainingMinutes = null;
    if (!fields.some(key => patch[key] !== undefined)) continue;
    changes.push({id: task.id, version: task.version, title: task.title, ...patch});
  }
  if (!changes.length && !questions.size) questions.add('请说明对应的任务和进度，例如“联调剩余 30 分钟”。');
  const clarifyIds = [...unclear.keys()];
  return {
    changes,
    ...questions.size ? {question: [...questions].join(' ')} : {},
    ...clarifyIds.length ? {clarifyIds} : {},
  };
}
