import {randomUUID} from 'node:crypto';
import {instant, nowInDefaultZone} from '../core/calendar-time.ts';
import type {Exchange, LocalEvent, LocalTask, TaskChange} from '../core/console-contracts.ts';
import {shortNames} from '../core/task-reference.ts';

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

// Resolve only unambiguous short names. A model or a fuzzy match cannot grant completion.
function references(tasks: LocalTask[]) {
  const index = new Map<string, LocalTask[]>();
  for (const task of tasks) {
    for (const word of shortNames(task.title)) index.set(word, [...index.get(word) ?? [], task]);
  }
  const aliases = [...index.keys()].sort((a,b) => b.length - a.length);
  return (clause: string) => {
    const found = new Set<LocalTask>();
    let last = 0, ambiguous = false, unsupported = false;
    for (let i = 0; i < clause.length; i++) {
      const word = aliases.find(w => clause.startsWith(w, i) &&
        !(/[a-z0-9]$/.test(w) && /^[a-z0-9]/.test(clause.slice(i+w.length))));
      if (!word) continue;
      const before = clause.slice(last, i);
      // Require an affirmative subject. “不是脚本写完了” and “听说脚本写完了”
      // have the same suffix as a correction, but give us no reliable result.
      if (last === 0) {
        if (!/^(?:我|已经|今天|昨天|刚才|其实|实际上|刚|把|关于|复盘|进度|更正|只有|还有|另外(?:一个)?|[:：])*$/.test(before)) unsupported = true;
      } else if (!/^(?:和|与|以及|还有|跟|、)$/.test(before)) break;
      const choices = index.get(word)!;
      if (choices.length > 1) ambiguous = true;
      else found.add(choices[0]);
      last = i + word.length;
      i = last - 1;
    }
    return {found: [...found], ambiguous, unsupported, tail:clause.slice(last)};
  };
}

function minutes(value: string) {
  if (value === '半小时' || value === '半个小时') return 30;
  const match = /^(\d+(?:\.\d+)?|[一二两三四五六七八九十]+)(?:个)?(小时|分钟|分)$/.exec(value);
  if (!match) return;
  const n = match[1].replace('两','二');
  const digit = (s: string) => '零一二三四五六七八九'.indexOf(s);
  let count = Number(n);
  if (Number.isNaN(count)) {
    const [tens, ones] = n.split('十');
    if (tens.length > 1 || (ones?.length ?? 0) > 1 || n.split('十').length > 2) return;
    count = ones === undefined ? digit(n) : (tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0);
  }
  const duration = count * (match[2] === '小时' ? 60 : 1);
  return Number.isSafeInteger(duration) && duration >= 0 ? duration : undefined;
}

type Progress = Pick<TaskChange, 'remainingWork'|'actualMinutes'|'remainingMinutes'|'progress'>;

function evidence(part: string): Progress | undefined {
  const word = part.replace(/^(?:都|也|均|全部|已经|已|刚|其实|今天|刚才|在线下|线下|我|的进度|是|[:：])+/, '');
  if (/^(?:完成|做完|写完|搞定|弄完|读完|看完|全部完成)(?:了|啦)?$/.test(word)) {
    return {progress:'done', remainingMinutes:0};
  }
  if (/^(?:还|根本|完全)?(?:没|没有|未|尚未)(?:开始|动手|做|写)(?:呢)?$/.test(word)) return {progress:'not-started'};
  if (/^(?:部分完成|只?(?:完成|做|写)了?(?:一半|一部分)|进行中)$/.test(word)) return {progress:'partial'};
  if (/^(?:进度)?(?:还)?(?:未知|不确定|不清楚|待确认)$/.test(word)) return {progress:'unknown'};
  const actual = /^(?:实际)?(?:共|一共|总共)?(?:花费|花|耗时|用时|用|做|投入)了?(.+)$/.exec(word) ?? /^实际(.+)$/.exec(word);
  const remaining = /^(?:还需要|还需|还要|剩下|剩余|还剩|剩)(.+)$/.exec(word);
  if (actual || remaining) {
    const value = minutes((actual ?? remaining)![1]);
    if (value !== undefined) return actual ? {actualMinutes:value} : {remainingMinutes:value};
  }
}

const doubt = /不(?:太|大|敢|能|怎么)?(?:确定|肯定|清楚|确认)|没把握|说不准|可能|好像|也许|似乎|大概|待确认|还要确认|还需确认/;
const completion = /完成|做完|写完|搞定|弄完|读完|看完/;
const durationCue = /分钟|小时|刻钟|半天|\d分$|\d(?:h|min|m)\b|还需|还要|剩余|还剩/;
const progressCue = /实际|花了|投入了|耗时|还需|还要|剩余|还剩/;

function subwork(part:string): Progress | undefined {
  const match = /^(.+?)(?:还需要|还需|还要)(.+)$/.exec(part);
  if (!match || doubt.test(match[1]) || /分钟|小时|刻钟|还需|还要|没|不|或|另一个/.test(match[1])) return;
  const value = minutes(match[2]);
  if (value !== undefined) return {remainingWork:match[1],remainingMinutes:value};
}

export function parseProgress(text: string, tasks: LocalTask[]): {
  changes: TaskChange[]; question?: string; clarifyIds?: string[];
} | undefined {
  const identify = references(tasks);
  const updates = new Map<LocalTask, Progress>();
  const uncertain = new Set<LocalTask>();
  const unclearDuration = new Set<LocalTask>();
  let question: string | undefined;
  const input = text.replace(/\n/g,'。').replace(/\s+/g,'').replace(/[「」]/g,'').toLowerCase();
  for (const sentence of input.split(/[。；;！!]/)) {
    if (!sentence || /[?？]|吗$|是否|如果|假如|希望|请帮|之前完成|之前写完|打算|计划在|预计|争取|假设/.test(sentence)) continue;
    if (/安排|计划/.test(sentence) && !progressCue.test(sentence) && !completion.test(sentence)) continue;
    // A qualification may precede or follow the claim. Explicitly naming a different
    // task limits the qualification to that task, even in the same sentence.
    const clauses = sentence.split(/[，,]/).map(clause => ({clause,...identify(clause)}));
    const doubts = clauses.filter(c => doubt.test(c.clause));
    let active: LocalTask[] = [];
    for (const {clause, found, ambiguous, unsupported, tail} of clauses) {
      const hasDuration = durationCue.test(clause) &&
        (active.length > 0 || (!unsupported && (ambiguous || found.length > 0)) || progressCue.test(clause));
      if (unsupported || ambiguous) {
        if (!ambiguous && doubt.test(clause) && evidence(tail)?.progress === 'done') {
          for (const task of found) uncertain.add(task);
          question = '哪些任务已经完成，哪些还需要继续？';
        } else if (hasDuration || (!unsupported && evidence(tail))) {
          // A new, ambiguous name must not bind the next reply to the previous task.
          question = '请说一下完整任务名和对应的进度或时长。';
        }
        active = [];
        continue;
      }
      if (found.length) active = found;
      const facts = evidence(tail) ?? (active.length === 1 ? subwork(tail) : undefined);
      if (!facts) {
        if (hasDuration) {
          for (const task of active) unclearDuration.add(task);
          question = '请说明对应的任务、实际投入或剩余时长，例如“联调剩余 30 分钟”。';
        } else if (/没.*完|未完成/.test(tail) || (active.length && completion.test(clause) && doubt.test(clause))) {
          for (const task of active) uncertain.add(task);
          question = '哪些任务已经完成，哪些还需要继续？';
        }
        continue;
      }
      if (!active.length || (active.length > 1 && (!/^(?:也)?(?:都|均|全部)/.test(tail) || facts.actualMinutes !== undefined))) {
        question = '这条进度对应哪项任务？请补充任务名。';
        if (hasDuration) for (const task of active) unclearDuration.add(task);
        continue;
      }
      for (const task of active) {
        if (facts.progress === 'done' && doubts.some(c => !c.found.length || c.found.includes(task))) {
          uncertain.add(task);
          question = '哪些任务已经完成，哪些还需要继续？';
          continue;
        }
        const old = updates.get(task) ?? {};
        if ((old.progress && facts.progress && old.progress !== facts.progress) ||
          (old.remainingWork && facts.remainingWork && old.remainingWork !== facts.remainingWork) ||
          (old.remainingMinutes !== undefined && facts.remainingMinutes !== undefined && old.remainingMinutes !== facts.remainingMinutes) ||
          (old.actualMinutes !== undefined && facts.actualMinutes !== undefined && old.actualMinutes !== facts.actualMinutes)) {
          uncertain.add(task);
          question = '请核对「' + task.title + '」的最新进度和剩余工作量。';
        } else updates.set(task, {...old, ...facts});
      }
    }
  }
  const changes: TaskChange[] = [];
  for (const [task, patch] of updates) {
    if (uncertain.has(task)) continue;
    if (unclearDuration.has(task)) {
      if (patch.progress === 'done') continue;
      // Preserve independent evidence, but never let a stale estimate drive a later continuation.
      if (task.remainingMinutes !== undefined || patch.remainingMinutes !== undefined) patch.remainingMinutes = null;
      delete patch.remainingWork;
    }
    if (patch.progress === 'not-started' && (patch.actualMinutes ?? 0) > 0) {
      uncertain.add(task);
      question = '你提到「' + task.title + '」还没开始，实际投入对应哪项任务？';
      continue;
    }
    if ((patch.actualMinutes ?? 0) > 0 && (patch.remainingMinutes ?? 0) > 0 && !patch.progress) patch.progress = 'partial';
    if (!patch.progress && task.progress === 'done' && (patch.remainingMinutes ?? 0) > 0) {
      uncertain.add(task);
      question = '「' + task.title + '」之前已完成，现在需要继续吗？';
      continue;
    }
    if (patch.progress && patch.progress !== 'done' && task.progress === 'done' && patch.remainingMinutes === undefined) {
      patch.remainingMinutes = null;
    }
    changes.push({id:task.id, version:task.version, title:task.title, requestId:randomUUID(), ...patch});
  }
  if (!changes.length && !question) return;
  const clarifyIds = [...new Set([...uncertain,...unclearDuration])].map(task => task.id);
  return clarifyIds.length ? {changes, question, clarifyIds} : {changes, question};
}
