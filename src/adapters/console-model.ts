import {fauxAssistantMessage, type FauxResponseFactory} from '@earendil-works/pi-ai/providers/faux';
import {deadlineClocks, PlanConstraints} from '../core/planning-preferences.ts';
import type {Goal} from '../core/planning.ts';
import type {TurnInput} from '../core/turn-intent.ts';

// Deliberately scripted task lists. Only the model response is simulated.
const planningFixture: FauxResponseFactory = request => {
  const message = request.messages.findLast(m => m.role === 'user');
  const input = JSON.parse(String(message?.content)) as {
    text: string; clarification: {user: string}[]; previous?: Goal; soft: string[];
  };
  const lines = [...input.clarification.map(t => t.user), input.text];
  const source = lines.join('，');
  const day = source.match(/今天|明天|后天|[本这下]?周[一二三四五六日天]|\d{4}-\d{2}-\d{2}/g)?.at(-1) ?? input.previous?.day;
  const time = [...deadlineClocks(source)].at(-1) ?? input.previous?.time;
  const respond = (v: unknown) => fauxAssistantMessage(JSON.stringify(v));
  const constraints: Goal['constraints'] = {};
  const cap = [...source.matchAll(/(?:每天|每日|上限)[^，。\d.+-]{0,6}([+-]?\d+)(?:\.(\d+))?\s*(分钟|小时)/g)].at(-1);
  if (cap) {
    const [, whole, fraction = '', unit] = cap;
    const minutes = Number(whole + fraction) * (unit === '小时' ? 60 : 1) / (10 ** fraction.length);
    if (!PlanConstraints.shape.dailyCapMinutes.safeParse(minutes).success) {
      return respond({kind: 'ask', question: '每日上限需为 30 到 480 分钟的整数。请重新说明，例如“每天 1.5 小时”。'});
    }
    constraints.dailyCapMinutes = minutes;
  }
  if (!day || !time) return respond({kind: 'ask', question: '希望哪一天、几点前完成？例如明天 18:00。'});
  const glossary = /术语/.test(source + input.soft.join(' ')) || input.previous?.soft.includes('术语表');
  const tasks = glossary ? [
    ['整理术语', '核心术语表'], ['检索实践', '运行记录'], ['复习笔记', '复习提纲'],
  ] : [
    ['接口联调', '联调记录'], ['整理讲稿', '演示脚本'], ['录制演示', '演示视频'], ['模拟面试', '问答清单'],
  ];
  const quiet = source.match(/(\d\d:\d\d)\s*(?:到|至)\s*(\d\d:\d\d)\s*勿扰/);
  if (quiet) constraints.quietHours = {start: quiet[1], end: quiet[2]};
  return respond({
    kind: 'plan', goal: input.previous?.goal ?? (glossary ? '向量检索入门' : 'RAG 面试演示'), day, time,
    constraints, soft: glossary ? ['术语表'] : [],
    tasks: tasks.map(([title, output]) => ({title, output, minutes: 45, effort: 'deep'})),
  });
};

/**
 * Offline replies, dispatched on the input's shape. A chat turn's reading is scripted by the caller and never
 * derived from its text. Without a script, the message goes to planning.
 */
export function consoleModel(intents?: (input: TurnInput) => unknown): FauxResponseFactory {
  return (request, ...rest) => {
    const message = request.messages.findLast(m => m.role === 'user');
    const input = JSON.parse(String(message?.content));
    if (!('events' in input)) return planningFixture(request, ...rest);
    return fauxAssistantMessage(JSON.stringify(intents?.(input as TurnInput) ?? {kind: 'goal'}));
  };
}
