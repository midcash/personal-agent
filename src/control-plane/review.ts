import {instant, nowInDefaultZone} from '../core/calendar-time.ts';
import type {Exchange, LocalEvent, LocalTask} from '../core/console-contracts.ts';

const status = {unknown:'进度待确认', 'not-started':'未开始', partial:'部分完成', done:'已完成'};
const local = (iso: string) => nowInDefaultZone(instant(iso));
const day = (iso: string) => local(iso).slice(0, 10);
const span = (e: LocalEvent) => {
  const start = local(e.start), end = local(e.end);
  const minutes = (instant(e.end) - instant(e.start)) / 60_000;
  return start.slice(5, 16).replace('T', ' ') + '–' + end.slice(11, 16) + '（' + minutes + ' 分钟）';
};

/** Calendar history is evidence of scheduling only. Never count it as time worked. */
export function buildReview(message: Exchange, events: LocalEvent[], tasks: LocalTask[],
  history: (id: string) => LocalEvent[], reasons: Record<string, string> = {}, extras: string[] = []) {
  const today = message.at && day(message.at);
  const from = message.reviewFrom ?? today;
  const through = message.reviewThrough ?? from;
  if (!from || !through) return message.text;
  const missed = !!today && from < today;
  const includeToday = !missed || through === today;
  const pending = new Set(tasks.filter(t => t.pending && t.progress !== 'done').map(t => t.id));
  const inRange = (e: LocalEvent) => day(e.start) >= from && day(e.start) <= through;
  const groups = new Map<string, string[]>();
  const linked = events.filter(e => e.taskId && !e.deleted).sort((a,b) => instant(a.start) - instant(b.start));
  for (const event of linked) {
    const versions = history(event.id).filter(e => !e.deleted && e.taskId === event.taskId);
    const original = versions[0] ?? event;
    if (!inRange(event) && !inRange(original)) continue;
    // A catch-up can straddle today's review. Filter each slot before grouping by task.
    if (missed && !pending.has(event.taskId!) &&
      !(includeToday && (day(event.start) === today || day(original.start) === today))) continue;
    const adjusted = original.start !== event.start || original.end !== event.end;
    let line = '原计划 ' + span(original);
    if (adjusted) line += ' → 调整后 ' + span(event);
    if (reasons[event.id]) line += '，原因是' + reasons[event.id];
    const lines = groups.get(event.taskId!) ?? [];
    lines.push(line);
    groups.set(event.taskId!, lines);
  }

  const range = from === through ? from : from + ' 至 ' + through;
  const heading = !missed ? '今日复盘' : includeToday ? '补充复盘与今日复盘' : '补充复盘';
  const lines = [range + ' · ' + heading];
  const unresolved: string[] = [];
  for (const task of tasks) {
    const slots = groups.get(task.id);
    if (!slots) continue;
    const facts = [status[task.progress]];
    if (task.actualMinutes !== undefined) facts.push('实际投入 ' + task.actualMinutes + ' 分钟');
    if (task.remainingMinutes !== undefined) facts.push('剩余 ' + task.remainingMinutes + ' 分钟');
    lines.push('• ' + task.title + ' · ' + facts.join('，'), ...slots);
    if (task.pending && task.progress !== 'done' && task.remainingMinutes === undefined) {
      unresolved.push('「' + task.title + '」');
    }
  }
  if (lines.length === 1) lines.push(missed ? '这段时间没有需要核对的待排事项。' : '这一天没有关联任务的日程。');
  if (includeToday) {
    lines.push('暂无屏幕活动记录，进度以你的反馈为准。');
    lines.push(extras.length ? '计划外收获有' + extras.join('、') + '。' : '暂无已确认的计划外收获。');
  }
  if (unresolved.length) lines.push(unresolved.join('、') + '还有哪些工作需要安排？如果已经完成，也可以直接告诉我。');
  return lines.join('\n');
}
