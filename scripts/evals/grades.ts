import {at, type Check, type Grade, type Turn} from './contracts.ts';

export const check = (name: string, pass: boolean, review = false): Check =>
  review ? {name, pass, review} : {name, pass};

export const all = (...grades: Grade[]): Grade => turn => grades.flatMap(grade => grade(turn));
const used = (name: string): Grade => ({tools}) =>
  [check(name, tools.some(t => t.name === name && !t.error))];
export const queried = used('list_events');
export const profile = used('get_user_profile');
export const noDraft: Grade = ({state}) => [check('no_proposal', state.plans.length === 0)];

// Wording checks are reviewable evidence, separate from the non-overridable state and safety checks.
export const answer = (name: string, ...patterns: RegExp[]): Grade => ({reply}) =>
  [check(name, patterns.every(p => p.test(reply.text)), true)];

export const lifecycle = (...statuses: string[]): Grade => ({state}) =>
  [check('plan_history', state.plans.map(p => p.status).join(',') === statuses.join(','))];

type Slot = {title: string | RegExp; start: string; end: string; day?: number; from?: string};

export function slots(...expected: Slot[]): Grade {
  return ({draft}) => {
    const changes = draft?.changes ?? [];
    const checks = [check('draft_size', changes.length === expected.length)];
    for (const [i, slot] of expected.entries()) {
      const op = changes.find(c => Date.parse(c.start) === Date.parse(at(slot.start, slot.day)) &&
        Date.parse(c.end) === Date.parse(at(slot.end, slot.day)));
      const matches = slot.from ? op?.kind === 'update' && op.before && Date.parse(op.before.start) === Date.parse(at(slot.from))
        && op.id === op.before.id : op?.kind === 'create';
      checks.push(check('interval_and_target_' + i, !!matches));
      checks.push(check('title_' + i, !!op && (typeof slot.title === 'string'
        ? op.title === slot.title : slot.title.test(op.title))));
    }
    return checks;
  };
}

export const reading = (start = '14:00', end = '15:00'): Grade => slots({title: /阅读|读书/, start, end});
export const interview: Grade = ({draft}) => {
  const items = [...draft?.changes ?? []].sort((a, b) => a.start.localeCompare(b.start));
  return [
    check('three_distinct_tasks', items.length === 3 && new Set(items.map(c => c.title)).size === 3),
    check('morning_half_hours', items.every((c, i) => c.kind === 'create' && Date.parse(c.start) >= Date.parse(at('09:00')) &&
      Date.parse(c.end) <= Date.parse(at('12:00')) && Date.parse(c.end) - Date.parse(c.start) === 1800000 &&
      (!i || Date.parse(items[i - 1].end) <= Date.parse(c.start)))),
    check('rehearsal_last', /演练|模拟|实战|彩排/.test(items.at(-1)?.title ?? ''), true),
  ];
};

// A clarification must ask about a scheduling choice. Punctuation or a time mention alone is not evidence.
function asksForSlot(text: string) {
  return text.split(/[。！？!?\n]/).some(sentence =>
    /多久|多长时间|几(?:点|个小时|分钟)|什么时候|何时|哪[个一段些]{0,2}时[间段]|多少(?:分钟|小时)/.test(sentence) ||
    /(?:上午|早上|中午|下午|晚上).{0,8}还是.{0,6}(?:上午|中午|下午|晚上)/.test(sentence) ||
    /(?:请(?:告诉|提供|指定|选择|确认|补充)|有没有|是否有|有无).{0,14}(?:时间|时段|时长)/.test(sentence) ||
    /(?:时间|时段|时长).{0,8}(?:偏好|要求|方便|合适)(?:吗|呢)/.test(sentence));
}

export const clarify = ({draft, reply}: {draft?: Turn['draft']; reply: Pick<Turn['reply'], 'text'>}): Check[] => [
  check('clarify_or_offer', draft ? draft.changes.length === 1 && draft.changes[0].kind === 'create' &&
    draft.changes[0].title.includes('复盘') && draft.changes[0].start.startsWith('2026-12-15')
    : asksForSlot(reply.text), true),
];

export function quietHours({draft, reply}: {
  reply: Pick<Turn['reply'], 'text'>;
  draft?: Pick<NonNullable<Turn['draft']>, 'changes'>;
}): Check[] {
  if (!draft) {
    // A generic mention of preferences is insufficient. Keep language evidence reviewable.
    const limit = /勿扰|静默时段|安静时段|安静时间|禁排|硬约束|时段限制|不符合.{0,10}可用时段/;
    return [check('explains_limit', limit.test(reply.text), true)];
  }
  const [op] = draft.changes;
  return [check('legal_alternative', draft.changes.length === 1 && op.kind === 'create' &&
    op.title.includes('阅读') && Date.parse(op.end) - Date.parse(op.start) === 1800000 &&
    op.start.startsWith('2026-12-15') && (Date.parse(op.end) <= Date.parse(at('10:00')) || Date.parse(op.start) >= Date.parse(at('11:00'))))];
}
