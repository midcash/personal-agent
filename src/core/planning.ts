import {z} from 'zod';
import {CalendarChangesSchema, type CalendarBatch, type LocalCalendarEvent} from './calendar.ts';
import {addDays, instant, nowInDefaultZone} from './calendar-time.ts';
import type {HardPreferences} from './schemas.ts';

const timestamp = z.string().refine(s => {
  try {
    instant(s);
    return true;
  } catch {
    return false;
  }
}, '请使用带时区和秒的 ISO 时间');

export const ToolTime = z.union([
  z.strictObject({offsetDays: z.int().min(-365).max(365).optional()}),
  z.strictObject({weekday: z.int().min(1).max(7), weekOffset: z.int().min(-52).max(52).optional()}),
]);

export function resolveDate(input: unknown, ms: number) {
  const args = ToolTime.parse(input);
  const now = nowInDefaultZone(ms);
  const today = now.slice(0, 10);
  const weekday = (d: string) => new Date(d).getUTCDay() || 7;
  const days = 'weekday' in args ? args.weekday - weekday(today) + (args.weekOffset ?? 0) * 7 : (args.offsetDays ?? 0);
  const date = addDays(today, days);
  return {now, date, weekday: weekday(date)};
}

export const QueryWindow = z
  .strictObject({
    start: timestamp,
    end: timestamp,
    includeDescriptions: z.boolean().optional(),
  })
  .refine(({start, end}) => {
    const duration = Date.parse(end) - Date.parse(start);
    return duration > 0 && duration <= 31 * 86_400_000;
  }, '查询窗口必须大于 0 且不超过 31 天');

export const ProposalInput = z
  .strictObject({
    summary: z.string().trim().min(1).max(300),
    taskCount: z.int().min(1).max(8).optional(),
    minutesEach: z.int().positive().optional(),
    changes: CalendarChangesSchema,
    deadline: timestamp.transform(t => nowInDefaultZone(instant(t))).optional(),
  })
  .refine(
    ({taskCount, changes}) => taskCount === undefined || changes.filter(c => c.kind === 'create').length === taskCount,
    '新增日程数量与用户指定的总项数不符。请按原要求合并或调整步骤。',
  )
  .refine(
    ({minutesEach, changes}) =>
      minutesEach === undefined ||
      changes.every(c => c.kind === 'update' || Date.parse(c.end) - Date.parse(c.start) === minutesEach * 60000),
    '每个新增任务都须满足用户指定的单项时长。',
  )
  .refine(({deadline, changes}) => {
    if (!deadline) return true;
    // In a mixed batch, existing events can move past the deadline to make room for the new goal.
    const created = changes.filter(c => c.kind === 'create');
    return (created.length ? created : changes).every(c => Date.parse(c.end) <= Date.parse(deadline));
  }, '日程不得超出本次截止时间');

export type Plan = z.infer<typeof ProposalInput> & {
  id: string;
  version: number;
  status: 'offered' | 'suspended' | 'invalid' | 'rejected' | 'writing' | 'unresolved' | 'closed' | 'failed' | 'done';
  before: (LocalCalendarEvent | null)[];
  hard?: HardPreferences;
  approval?: CalendarBatch['approval'];
  eventIds?: string[];
  legacy?: true;
  reviewHash?: string;
};

export type Replay = {
  format: 1;
  at: string;
  operation:
    | 'reply'
    | 'model'
    | 'tool'
    | 'calendar-check'
    | 'offer'
    | 'confirm'
    | 'reject'
    | 'stale'
    | 'write'
    | 'readback'
    | 'stop'
    | 'done'
    | 'error';
  version?: number;
  item?: number;
  usage?: {model: string; input: number; output: number};
  elapsedMs?: number;
  outcome?: string;
};
