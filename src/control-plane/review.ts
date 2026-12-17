import {randomUUID} from 'node:crypto';
import {instant, nowInDefaultZone} from '../core/calendar-time.ts';
import type {Exchange, LocalEvent, LocalTask, TaskChange} from '../core/console-contracts.ts';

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
  const inRange = (e: LocalEvent) => day(e.start) >= from && day(e.start) <= through;
  const groups = new Map<string, string[]>();
  const linked = events.filter(e => e.taskId && !e.deleted).sort((a,b) => instant(a.start) - instant(b.start));
  for (const event of linked) {
    const versions = history(event.id).filter(e => !e.deleted && e.taskId === event.taskId);
    const original = versions[0] ?? event;
    if (!inRange(event) && !inRange(original)) continue;
    const adjusted = original.start !== event.start || original.end !== event.end;
    let line = '原计划 ' + span(original);
    if (adjusted) line += ' → 调整后 ' + span(event);
    if (reasons[event.id]) line += '，原因是' + reasons[event.id];
    const lines = groups.get(event.taskId!) ?? [];
    lines.push(line);
    groups.set(event.taskId!, lines);
  }

  const range = from === through ? from : from + ' 至 ' + through;
  const lines = [range + (missed ? ' · 补充复盘' : ' · 今日复盘')];
  const unresolved: string[] = [];
  for (const task of tasks) {
    const slots = groups.get(task.id);
    if (!slots || (missed && (task.progress === 'done' || !task.pending))) continue;
    const facts = [status[task.progress]];
    if (task.actualMinutes !== undefined) facts.push('实际投入 ' + task.actualMinutes + ' 分钟');
    if (task.remainingMinutes !== undefined) facts.push('剩余 ' + task.remainingMinutes + ' 分钟');
    lines.push('• ' + task.title + ' · ' + facts.join('，'), ...slots);
    if (task.pending && task.progress !== 'done' && task.remainingMinutes === undefined) {
      unresolved.push('「' + task.title + '」');
    }
  }
  if (lines.length === 1) lines.push(missed ? '这段时间没有需要核对的待排事项。' : '这一天没有关联任务的日程。');
  if (!missed) {
    lines.push('暂无屏幕活动记录，进度以你的反馈为准。');
    lines.push(extras.length ? '计划外收获有' + extras.join('、') + '。' : '暂无已确认的计划外收获。');
  }
  if (unresolved.length) lines.push(unresolved.join('、') + '还有哪些工作需要安排？如果已经完成，也可以直接告诉我。');
  return lines.join('\n');
}

// Resolve only unambiguous short names. A model or a fuzzy match cannot grant completion.
const names = [
  ['联调'], ['脚本','讲稿'], ['模拟面试','线下面试','面试'], ['阅读'], ['录制'], ['术语表','术语'], ['笔记'],
];

function references(tasks: LocalTask[]) {
  const index = new Map<string, LocalTask[]>();
  for (const task of tasks) {
    const title = task.title.replace(/\s+/g,'').toLowerCase();
    const words = new Set([title]);
    for (const group of names) if (group.some(word => title.includes(word))) {
      for (const word of group) words.add(word);
    }
    for (const word of words) if (word) index.set(word, [...index.get(word) ?? [], task]);
  }
  const aliases = [...index.keys()].sort((a,b) => b.length - a.length);
  return (clause: string) => {
    const found = new Set<LocalTask>();
    let last = 0, ambiguous = false, unsupported = false;
    for (let i = 0; i < clause.length; i++) {
      const word = aliases.find(w => clause.startsWith(w, i));
      if (!word) continue;
      const before = clause.slice(last, i);
      // Require an affirmative subject. “不是脚本写完了” and “听说脚本写完了”
      // have the same suffix as a correction, but give us no reliable result.
      if (last === 0) {
        if (!/^(?:我|已经|今天|昨天|刚才|其实|实际上|刚|把|关于|复盘|进度|更正|只有|还有|另外(?:一个)?|[:：])*$/.test(before)) unsupported = true;
      } else if (!/^(?:和|与|以及|还有|跟|、)$/.test(before)) unsupported = true;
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

export function parseProgress(text: string, tasks: LocalTask[]): {changes: TaskChange[]; question?: string} | undefined {
  const identify = references(tasks);
  const updates = new Map<LocalTask, Progress>();
  const uncertain = new Set<LocalTask>();
  let question: string | undefined;
  const input = text.replace(/\n/g,'。').replace(/\s+/g,'').replace(/[「」]/g,'').toLowerCase();
  for (const sentence of input.split(/[。；;！!]/)) {
    if (!sentence || /[?？]|吗$|是否|如果|假如|希望|请帮|之前完成|之前写完|打算|计划在|预计|争取|假设/.test(sentence)) continue;
    let active: LocalTask[] = [];
    for (const clause of sentence.split(/[，,]/)) {
      const {found, ambiguous, unsupported, tail} = identify(clause);
      if (unsupported) {
        active = [];
        continue;
      }
      if (ambiguous) {
        question = '有多个名称相近的任务，请说一下完整任务名。';
        active = [];
        continue;
      }
      if (found.length) active = found;
      // A follow-up such as “异常处理还要半小时” belongs to the preceding task.
      const part = !found.length && active.length === 1 && updates.has(active[0])
        ? tail.replace(/^(?:异常处理|剩下的|剩余部分|收尾|后续|下一步)(?=还需要|还需|还要)/,'') : tail;
      const facts = evidence(part);
      if (facts?.remainingMinutes && tail!==part) facts.remainingWork=tail.slice(0,tail.length-part.length);
      if (!facts) {
        if (/没.*完|未完成|可能.*完|好像.*完|不确定.*完|也许.*完/.test(tail)) {
          for (const task of active) uncertain.add(task);
          question = '哪些任务已经完成，哪些还需要继续？';
        }
        continue;
      }
      if (!active.length || (active.length > 1 && (!/^(?:也)?(?:都|均|全部)/.test(tail) || facts.actualMinutes !== undefined))) {
        question = '这条进度对应哪项任务？请补充任务名。';
        continue;
      }
      for (const task of active) {
        const old = updates.get(task) ?? {};
        if ((old.progress && facts.progress && old.progress !== facts.progress) ||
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
    if (patch.progress === 'not-started' && (patch.actualMinutes ?? 0) > 0) {
      question = '你提到「' + task.title + '」还没开始，实际投入对应哪项任务？';
      continue;
    }
    if ((patch.actualMinutes ?? 0) > 0 && (patch.remainingMinutes ?? 0) > 0 && !patch.progress) patch.progress = 'partial';
    if (!patch.progress && task.progress === 'done' && (patch.remainingMinutes ?? 0) > 0) {
      question = '「' + task.title + '」之前已完成，现在需要继续吗？';
      continue;
    }
    if (patch.progress && patch.progress !== 'done' && task.progress === 'done' && patch.remainingMinutes === undefined) {
      patch.remainingMinutes = null;
    }
    changes.push({id:task.id, version:task.version, title:task.title, requestId:randomUUID(), ...patch});
  }
  return changes.length || question ? {changes, question} : undefined;
}
