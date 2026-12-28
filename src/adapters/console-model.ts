import {fauxAssistantMessage, fauxToolCall, type FauxResponseFactory} from '@earendil-works/pi-ai/providers/faux';
import {addDays} from '../core/calendar-time.ts';
import type {LocalCalendarEvent} from '../core/calendar.ts';

// Scripted transcripts only. The real harness validates and executes every call.
export const fixtures = {
  'GOAL-01': '我想准备一次 RAG 项目的面试演示。',
  'CAL-01': '周五 16:00 前完成 RAG 项目演示准备，安排联调、讲稿和两次演练，每天最多 2 小时。',
  'CAL-03': '周五 16:00 前完成 RAG 项目演示准备。',
  'PREF-01': '周五 18:00 前学习向量检索。我喜欢先看术语表，22:00 到 10:30 勿扰，每天最多 90 分钟。',
};
const demo = new Set([
  fixtures['CAL-01'],
  fixtures['CAL-03'],
  '后天 18:00',
  '后天 18:00 前完成',
  '后天 18:00 前准备演示',
]);
const reading = '明天下午安排一小时阅读';
const reschedule = '把阅读挪到后天下午';
const choices = new Set([...demo, reading, reschedule, fixtures['PREF-01']]);

function userText(content: string) {
  const prefix = '[系统状态同步] ';
  const separator = '\n[用户消息]\n';
  const index = content.indexOf('\n');
  if (!content.startsWith(prefix) || index < 0 || !content.startsWith(separator, index)) return content;
  try {
    const header = JSON.parse(content.slice(prefix.length, index));
    if (Array.isArray(header?.updates) && Object.keys(header).length === 1) {
      return content.slice(index + separator.length);
    }
  } catch { /* A malformed header is ordinary user text. */ }
  return content;
}

export const planningFixture: FauxResponseFactory = ({messages}) => {
  const last = messages.findLastIndex(m => m.role === 'user');
  const inputs = messages.flatMap(m => (m.role === 'user' && typeof m.content === 'string' ? [userText(m.content)] : []));
  const latest = inputs.at(-1) ?? '';
  const text =
    latest === '请根据最新日历重新规划上一份已失效的草案。' ? (inputs.findLast(t => choices.has(t)) ?? '') : latest;
  const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage(fauxToolCall(name, args), {stopReason: 'toolUse'});
  const reply = (message: string) => fauxAssistantMessage(message);
  const results = messages.slice(last + 1).filter(m => m.role === 'toolResult');
  const result = results.at(-1);
  if (result?.isError) return reply('操作未完成，请检查日期、日历冲突或已有约束。');
  if (result?.toolName === 'submit_calendar_proposal') return reply('请查看草案并点击确认，尚未写入。');
  if (text === fixtures['GOAL-01'] || text === '准备私有演示') {
    return reply('请补充希望何时完成，例如“后天 18:00”。');
  }
  const query = text === '明天忙吗？';
  const read = text === reading;
  const move = text === reschedule;
  const glossary = text === fixtures['PREF-01'];
  const friday = glossary || text === fixtures['CAL-01'] || text === fixtures['CAL-03'];
  if (!query && !choices.has(text)) {
    return reply('Mock 仅支持预设示例。已有草案可通过卡片操作，自由对话请切换真实模型。');
  }
  if (!results.length) return call('get_time', {offsetDays: 1});
  function data(name: string) {
    const block = results.find(r => r.toolName === name)?.content[0];
    if (block?.type === 'text') return JSON.parse(block.text);
  }
  const {date, weekday, now} = data('get_time') as {date: string; weekday: number; now: string};
  // get_time returned tomorrow. The demo needs two days, so start today if tomorrow is Friday.
  const startToday = friday && weekday === 5;
  const firstDay = startToday ? now.slice(0, 10) : date;
  const stamp = (d: number, time: string) => addDays(firstDay, d) + 'T' + time + ':00+08:00';
  if (results.length === 1) {
    return call('list_events', {start: stamp(0, '00:00'), end: stamp(query ? 1 : 2, '00:00')});
  }
  const events = data('list_events') as LocalCalendarEvent[];
  if (query) return reply('明天有 ' + events.length + ' 项日程。');
  if (results.length === 2) return call('get_user_profile', {});
  if (read || move) {
    const existing = events.filter(e => e.title === '阅读');
    if (move && (existing.length !== 1 || existing[0].locked)) return reply('请先确认有一项可调整的未锁定阅读日程。');
    const d = move ? 1 : 0;
    const change: Parameters<typeof fauxToolCall>[1] = move
      ? {kind: 'update', id: existing[0].id, expectedVersion: existing[0].version}
      : {kind: 'create'};
    const slot = [
      ['14:00', '15:00'],
      ['15:00', '16:00'],
      ['16:00', '17:00'],
    ].find(
      ([start, end]) =>
        !events.some(
          e => Date.parse(e.start) < Date.parse(stamp(d, end)) && Date.parse(e.end) > Date.parse(stamp(d, start)),
        ),
    );
    if (!slot) return reply('示例时段不足，未生成草案。');
    return call('submit_calendar_proposal', {
      summary: move ? '调整阅读时间' : '安排阅读',
      changes: [{...change, title: '阅读', start: stamp(d, slot[0]), end: stamp(d, slot[1])}],
    });
  }
  const tasks = glossary ? ['整理术语表', '检索实践', '复习笔记'] : ['接口联调', '整理讲稿', '录制演示', '模拟面试'];
  const windows = [
    [0, '10:30', '11:15'],
    [0, '12:00', '12:45'],
    [0, '13:00', '13:45'],
    [0, '17:30', '18:15'],
    [1, '11:00', '11:45'],
    [1, '13:00', '13:45'],
    [1, '16:00', '16:45'],
  ] as const;
  const used = [0, 0];
  const changes = [];
  for (const [d, a, b] of windows) {
    const start = stamp(d, a),
      end = stamp(d, b);
    if (
      used[d] >= 2 || Date.parse(start) <= Date.parse(now) ||
      events.some(e => Date.parse(e.start) < Date.parse(end) && Date.parse(e.end) > Date.parse(start))
    )
      continue;
    used[d]++;
    changes.push({kind: 'create', title: tasks[changes.length], start, end});
    if (changes.length === tasks.length) break;
  }
  if (changes.length < tasks.length) return reply('示例时段不足，未生成草案。');
  return call('submit_calendar_proposal', {
    summary: glossary ? '向量检索入门' : 'RAG 面试演示',
    deadline: stamp(friday && !startToday ? (5 - weekday + 7) % 7 : 1, friday && !glossary ? '16:00' : '18:00'),
    changes,
  });
};
