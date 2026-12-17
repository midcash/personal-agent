import {z} from 'zod';
import {TimeWindowSchema, type HardPreferences} from './schemas.ts';

export const PlanConstraints = z.strictObject({
  quietHours: TimeWindowSchema.optional(),
  dailyCapMinutes: z.int().min(30).max(480).optional(),
  bufferMinutes: z.int().min(0).max(60).optional(),
  deepWorkWindows: z.array(TimeWindowSchema).min(1).max(6).optional(),
  lightWindows: z.array(TimeWindowSchema).max(6).optional(),
});
type Overrides = z.infer<typeof PlanConstraints>;

function normalizeClocks(source: string) {
  return source.replace(/(?<!\d)(上午|下午|晚上|凌晨|中午)?\s*([01]?\d|2[0-3])\s*(?:[:：]([0-5]\d)|点(?:([0-5]?\d)分?|半)?)(?!\d)/g,
    (raw, period, h, mm, mins) => {
      let hour = Number(h);
      if (hour === 12 && (period === '晚上' || period === '凌晨')) hour = 0;
      else if (hour < 12 && ['下午', '晚上', '中午'].includes(period)) hour += 12;
      const minutes = mm ?? mins ?? (raw.endsWith('半') ? '30' : '00');
      return String(hour).padStart(2, '0') + ':' + minutes.padStart(2, '0');
    });
}

function clockValues(source: string) {
  return new Set(normalizeClocks(source).match(/(?<!\d)(?:[01]\d|2[0-3]):[0-5]\d(?!\d)/g));
}

const singleBoundary = /(\d{2}:\d{2})\s*(?:以|之)?(前|后)\s*(?:勿扰|(?:不要?|别|禁止)再?(?:给我)?(?:安排|排|打扰))/g;

function normalizeBans(source: string) {
  // “不要在晚上9点后安排” and “晚上9点后不要安排” express the same boundary.
  return normalizeClocks(source).replace(/(?:不要|别|禁止)在?\s*(\d{2}:\d{2})\s*(?:以|之)?(前|后)\s*(?:安排|排|打扰)/g, '$1$2不排');
}

export function deadlineClocks(source: string) {
  const text = normalizeBans(source).replace(singleBoundary, '')
    .replace(/\d{2}:\d{2}\s*(?:到|至|[-~—])\s*\d{2}:\d{2}/g, '');
  return clockValues(text);
}

const restore = /(?:恢复|重置|改回|回到|还原|用回|采用|使用).{0,6}(?:默认|原始)/;
const quietQuestion = '请单独说明勿扰时段，例如 23:00 到 08:30 勿扰。';
const durationQuestion = '请明确每日上限和缓冲分钟数。';

// Compare integer quantities exactly. Never match just the suffix of a decimal.
export function durationMinutes(clause: string) {
  const values = [...clause.matchAll(/(?<![\d.+-])(\d+)(?:\.(\d+))?\s*(分钟|小时)/g)];
  if (values.length !== 1) return;
  const [, whole, fraction = '', unit] = values[0];
  const numerator = Number(whole + fraction) * (unit === '小时' ? 60 : 1);
  const minutes = numerator / (10 ** fraction.length);
  if (Number.isSafeInteger(numerator) && Number.isSafeInteger(minutes)) return minutes;
}

function quietWindow(clauses: string[], current: HardPreferences, base: HardPreferences) {
  let expected: HardPreferences['quietHours'] | undefined = current.quietHours;
  for (const clause of clauses) {
    const boundaries = [...normalizeBans(clause).matchAll(singleBoundary)];
    if (boundaries.length) {
      for (const [, clock, side] of boundaries) {
        if (expected) expected = {...expected, [side === '后' ? 'start' : 'end']: clock};
      }
    } else if (/勿扰|不要打扰|禁排|(?:不要|不|别)(?:安排|排)任务/.test(clause)) {
      if (restore.test(clause)) expected = base.quietHours;
      else {
        const pair = [...clockValues(clause)];
        expected = pair.length === 2 ? {start: pair[0], end: pair[1]} : undefined;
      }
    }
  }
  return expected;
}

/** Compare model changes to user evidence. Return just the per-goal overrides, never mutate the base. */
export function reviewPreferences(source: string, base: HardPreferences, old: Overrides, patch: Overrides): Overrides | string {
  const current = {...base, ...old};
  const result = {...old, ...patch};
  const clauses = source.split(/[，,。；;\n]/);
  const quiet = quietWindow(clauses, current, base);
  if (!quiet || quiet.start === quiet.end) return quietQuestion;
  // An explicit return to the base may be omitted from the model's patch.
  const resetQuiet = quiet.start === base.quietHours.start && quiet.end === base.quietHours.end;
  const proposed = patch.quietHours ?? (resetQuiet ? base.quietHours : current.quietHours);
  if (quiet.start !== proposed.start || quiet.end !== proposed.end) return quietQuestion;
  if (resetQuiet) delete result.quietHours;

  for (const field of ['dailyCapMinutes', 'bufferMinutes'] as const) {
    const keyword = field === 'dailyCapMinutes' ? /每天|每日|一天|上限/ : /缓冲|间隔|休息/;
    const clause = clauses.findLast(c => keyword.test(c) && /分钟|小时|默认|原始/.test(c));
    const expected = !clause ? current[field] : restore.test(clause) ? base[field] : durationMinutes(clause);
    if (expected === undefined) return durationQuestion;
    const proposed = patch[field] ?? (expected === base[field] ? base[field] : current[field]);
    if (proposed !== expected) return durationQuestion;
    if (expected === base[field]) delete result[field];
  }

  const clocks = clockValues(source);
  for (const field of ['deepWorkWindows', 'lightWindows'] as const) {
    const windows = patch[field];
    if (!windows || JSON.stringify(windows) === JSON.stringify(current[field])) continue;
    if (windows.some(w => !clocks.has(w.start) || !clocks.has(w.end))) return '请明确可用时段的起止时间。';
  }
  return result;
}
