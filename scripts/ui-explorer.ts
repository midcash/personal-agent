import {z} from 'zod';
import {exercise, observeUi, type Action, type View} from './ui-browser.ts';
import {issue, randomSource} from './ui-properties.ts';

interface Page {
  goto(url: string): Promise<unknown>;
  snapshot(options: {scope: 'full_page'}): Promise<string>;
  waitForFunction(fn: () => boolean, arg: undefined, options: {timeout: number}): Promise<unknown>;
  evaluate(fn: typeof exercise, actions: Action[]): Promise<View>;
  cdp(method: string, params: Record<string, string>): Promise<{identifier: string}>;
}

const examples = ['明天忙吗？', '明天下午安排一小时阅读', '把阅读挪到后天下午'];
const strange = [
  ' \n\t',
  '😀🤯📆',
  'e\u0301\u200b\u202e逆序',
  '复核 <script>throw 1</script>',
  '\'"\\\n&<>',
  '{}[]%?#/../',
  '开头\u0000末尾',
  '🧑🏽‍💻'.repeat(18),
  '0'.repeat(120),
  '確認？\n取消！',
  '首行\n\n末行',
];
export const replaySchema = z
  .array(
    z.strictObject({
      op: z.enum(['click', 'select', 'type', 'probe', 'escape']),
      target: z.string().max(3000),
      value: z.string().max(3000).optional(),
      index: z.int().nonnegative().optional(),
      hits: z.int().min(1).max(8).optional(),
      rapid: z.boolean().optional(),
    }),
  )
  .max(5000);

function generator(seed: number) {
  const next = randomSource(seed);
  const pick = <T>(items: T[]) => items[next(items.length)];
  let newSessions = 0,
    sinceQuery = 50;
  return (choices: Action[], remaining: number): Action[] => {
    const chat = choices.find(c => c.target === '发送消息');
    if (chat && sinceQuery >= 50) {
      sinceQuery = 0;
      return [{...chat, op: 'probe'}];
    }
    sinceQuery++;
    const nav = choices.filter(a => ['下一页', '上一页', '今天'].includes(a.target));
    if (nav.length === 3 && next(16) === 0 && remaining >= 2) {
      const first = pick(nav);
      return [{...first, rapid: true}, pick(nav)];
    }
    const pool = choices.flatMap(a => {
      if (
        a.target === '新建会话' ||
        a.target.startsWith('CAL-') ||
        a.target.startsWith('GOAL-') ||
        a.target.startsWith('PREF-')
      )
        return newSessions < 5 ? [a] : [];
      if (a.op === 'type') return [a, a, a];
      return ['新建日程', '发送', '确认安排', '设置', '返回', '添加日程', '关闭', '编辑', '排期偏好', '日历'].includes(
        a.target,
      )
        ? [a, a, a, a]
        : [a];
    });
    if (!pool.length || next(22) === 0) return [{op: 'escape', target: 'Escape'}];
    const a = {...pick(pool)};
    if (a.target === '新建会话' || /^(CAL|PREF|GOAL)-/.test(a.target)) newSessions++;
    if (a.op === 'select') a.value = pick(examples);
    else if (a.op === 'type') {
      a.value =
        a.target === 'day'
          ? pick(['2024-02-29', '2026-12-15', '2026-02-30', ''])
          : ['start', 'end'].includes(a.target)
            ? pick(['00:00', '23:59', '10:30', ''])
            : a.target === '模拟时间 UTC+8'
              ? pick(['2026-12-15T11:00', '2027-01-01T00:00', ''])
              : a.target === '发送消息' && next(2) === 0
                ? pick(examples)
                : pick(strange);
    } else if (next(4) === 0) a.hits = 2 + next(6);
    return [a];
  };
}

type Options = {seed: number; steps: number; url: string; replay?: Action[]};
type Run = {trace: Action[]; failure?: string; missing?: string};

export async function explore(page: Page, {seed, steps, url, replay}: Options): Promise<Run> {
  const trace: Action[] = [];
  let observer: string | undefined;
  try {
    observer = (
      await page.cdp('Page.addScriptToEvaluateOnNewDocument', {
        source: 'if (location.origin === ' + JSON.stringify(url) + ') (' + observeUi.toString() + ')()',
      })
    ).identifier;
    await page.goto(url);
    await page.waitForFunction(
      () =>
        !!document.querySelector('#calendar .day') ||
        !!window.__testConsole?.error ||
        !!document.querySelector('#root>.blank button'),
      undefined,
      {timeout: 12000},
    );
    await page.snapshot({scope: 'full_page'});
    let current = await page.evaluate(exercise, []);
    const generate = generator(seed);
    const count = replay?.length ?? steps;
    while (true) {
      if (current.missing) return {trace, missing: current.missing};
      const failure = issue(current.snapshot);
      if (failure || trace.length >= count) return {trace, failure};
      let batch: Action[];
      if (replay) {
        const start = trace.length;
        let end = start + 1;
        while (end < count && replay[end - 1].rapid) end++;
        batch = replay.slice(start, end);
      } else batch = generate(current.choices, count - trace.length);
      trace.push(...batch);
      current = await page.evaluate(exercise, batch);
    }
  } finally {
    if (observer) await page.cdp('Page.removeScriptToEvaluateOnNewDocument', {identifier: observer});
  }
}
