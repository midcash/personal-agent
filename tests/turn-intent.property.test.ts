import fc from 'fast-check';
import {describe, expect, test} from 'vitest';
import type {LocalTask} from '../src/core/console-contracts.ts';
import {checkProgress, TurnIntentSchema, type ProgressClaim} from '../src/core/turn-intent.ts';
import {pbtParams} from './pbt-config.ts';

// The model's reading is untrusted input. These properties state what the server accepts from it.

const pad = (n: number) => String(n).padStart(2, '0');
const taskRefArb = fc.integer({min: 1, max: 40}).map(n => 't' + n);
const eventRefArb = fc.integer({min: 1, max: 40}).map(n => 'e' + n);
const clockArb = fc.tuple(fc.integer({min: 0, max: 23}), fc.integer({min: 0, max: 59})).map(([h, m]) => pad(h) + ':' + pad(m));
const wordsArb = (max: number) => fc.array(fc.constantFrom('联', '调', '完', '成', '还', '要', 'M', 'c', 'P', '3', '0', ' ', '，'),
  {minLength: 1, maxLength: max}).map(chars => chars.join('')).filter(text => text.trim() !== '');
// A model may write null for a field it leaves out, or leave the key out.
const maybe = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, {nil: null});
const progressValueArb = fc.constantFrom('done' as const, 'partial' as const, 'not-started' as const, 'unknown' as const);

const itemArb = fc.record({
  task: taskRefArb, quote: wordsArb(30), progress: maybe(progressValueArb), actualMinutes: maybe(fc.integer({min: 0, max: 1440})),
  remainingMinutes: maybe(fc.integer({min: 0, max: 1440})), remainingWork: maybe(wordsArb(20)),
}, {requiredKeys: ['task', 'quote']});
const progressReadingArb = (minItems: number) => fc.record({
  kind: fc.constant('progress'), items: fc.array(itemArb, {minLength: minItems, maxLength: 5}),
  ask: maybe(fc.record({question: wordsArb(30), tasks: fc.array(taskRefArb, {maxLength: 5})})),
}, {requiredKeys: ['kind', 'items']});
const readingArbs = {
  simple: fc.constantFrom('goal', 'continue', 'keep', 'overlap', 'review', 'delete', 'confirm').map(kind => ({kind})),
  task: fc.record({kind: fc.constant('task'), title: wordsArb(40)}),
  progress: progressReadingArb(1),
  shift: fc.record({
    kind: fc.constant('shift'), event: maybe(eventRefArb), minutes: maybe(fc.integer({min: 1, max: 1440})), until: maybe(clockArb),
    day: maybe(fc.constantFrom('今天', '明天', '后天')), time: maybe(clockArb),
  }, {requiredKeys: ['kind']}),
  parallel: fc.record({
    kind: fc.constant('parallel'), host: eventRefArb, task: maybe(taskRefArb), activity: maybe(wordsArb(20)),
    hostKind: fc.constantFrom('seated', 'walking', 'other'), activityKind: fc.constantFrom('listening', 'reading', 'other'),
    minutes: maybe(fc.integer({min: 1, max: 1440})),
  }, {requiredKeys: ['kind', 'host', 'hostKind', 'activityKind']}),
  extra: fc.record({kind: fc.constant('extra'), text: wordsArb(40)}),
  ask: fc.record({kind: fc.constant('ask'), question: wordsArb(40)}),
};
type Reading = Record<string, unknown>;
const readingArb: fc.Arbitrary<Reading> = fc.oneof(readingArbs.simple, readingArbs.task, progressReadingArb(0),
  readingArbs.shift, readingArbs.parallel, readingArbs.extra, readingArbs.ask);

function hasNull(value: unknown): boolean {
  if (value === null) return true;
  return typeof value === 'object' && Object.values(value as object).some(hasNull);
}
function dropNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropNulls);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null).map(([k, v]) => [k, dropNulls(v)]));
}

// Invalid values for one field, by what the field may hold.
const tooLong = (max: number) => 'x'.repeat(max + 1);
const bad = {
  taskRef: fc.constantFrom('task-1', 't', 'T1', '1', 'e1', ' t1', 't1.5', '接口联调'),
  eventRef: fc.constantFrom('evt-1', 'e', 'E1', '1', 't1', 'e1 ', '动车'),
  minutes: fc.constantFrom<unknown>(0, -1, 1.5, 1441, '30'),
  progressMinutes: fc.constantFrom<unknown>(-1, 0.5, 1441, '30'),
  clock: fc.constantFrom('24:00', '7:30', '12:5', '12:60', '1230', 'noon', ''),
  day: fc.constantFrom('下周一', '2026-12-19', 'tomorrow', '明日'),
  progress: fc.constantFrom('finished', 'half', 'Done', ''),
  text: (max: number) => fc.constantFrom('', '   ', tooLong(max)),
};
type Corruption = [keyof typeof readingArbs, fc.Arbitrary<unknown>, (reading: Reading, value: unknown) => Reading];
const firstItem = (field: string) => (r: Reading, value: unknown): Reading =>
  ({...r, items: [{...(r.items as Reading[])[0], [field]: value}]});
const without = (key: string) => (r: Reading): Reading => Object.fromEntries(Object.entries(r).filter(([k]) => k !== key));
const corruptions: Corruption[] = [
  ['task', bad.text(100), (r, v) => ({...r, title: v})],
  ['task', fc.constant(null), without('title')],
  ['progress', bad.taskRef, firstItem('task')],
  ['progress', bad.text(200), firstItem('quote')],
  ['progress', bad.progress, firstItem('progress')],
  ['progress', bad.progressMinutes, firstItem('actualMinutes')],
  ['progress', bad.progressMinutes, firstItem('remainingMinutes')],
  ['progress', bad.text(60), firstItem('remainingWork')],
  ['progress', fc.constant(null), (r) => ({...r, items: Array.from({length: 21}, () => (r.items as Reading[])[0])})],
  ['progress', bad.text(200), (r, v) => ({...r, ask: {question: v, tasks: []}})],
  ['progress', bad.taskRef, (r, v) => ({...r, ask: {question: '哪一项？', tasks: [v]}})],
  ['shift', bad.eventRef, (r, v) => ({...r, event: v})],
  ['shift', bad.minutes, (r, v) => ({...r, minutes: v})],
  ['shift', bad.clock, (r, v) => ({...r, until: v})],
  ['shift', bad.clock, (r, v) => ({...r, time: v})],
  ['shift', bad.day, (r, v) => ({...r, day: v})],
  ['parallel', bad.eventRef, (r, v) => ({...r, host: v})],
  ['parallel', fc.constant(null), without('host')],
  ['parallel', bad.taskRef, (r, v) => ({...r, task: v})],
  ['parallel', bad.text(60), (r, v) => ({...r, activity: v})],
  ['parallel', fc.constantFrom('car', 'train', ''), (r, v) => ({...r, hostKind: v})],
  ['parallel', fc.constantFrom('writing', 'deep', ''), (r, v) => ({...r, activityKind: v})],
  ['parallel', bad.minutes, (r, v) => ({...r, minutes: v})],
  ['extra', bad.text(120), (r, v) => ({...r, text: v})],
  ['ask', bad.text(200), (r, v) => ({...r, question: v})],
  ['simple', fc.constantFrom('move', 'plan', 'Goal', ''), (r, v) => ({...r, kind: v})],
];
const corruptedArb = fc.constantFrom(...corruptions).chain(([kind, value, apply]) =>
  fc.tuple(readingArbs[kind] as fc.Arbitrary<Reading>, value).map(([reading, v]) => ({reading: apply(reading, v), kind})));

describe('turn reading schema', () => {
  test('a well-formed reading is accepted, null reads as absent, and the result is stable', () => {
    fc.assert(fc.property(readingArb, reading => {
      const parsed = TurnIntentSchema.parse(reading) as Reading;
      expect(parsed.kind).toBe(reading.kind);
      expect(hasNull(parsed)).toBe(false);
      expect(TurnIntentSchema.parse(dropNulls(reading))).toEqual(parsed);
      expect(TurnIntentSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    }), pbtParams({seedOffset: 701, numRuns: 300}));
  });

  test('a field the schema does not name is rejected, at the top level or inside a progress item; a goal keeps only its kind', () => {
    const extraKey = fc.constantFrom('date', 'id', 'compatible', 'confidence', 'eventId', 'start');
    fc.assert(fc.property(readingArb, extraKey, fc.oneof(fc.string(), fc.integer(), fc.boolean()), fc.boolean(),
      (reading, key, value, nested) => {
        const items = reading.items as Reading[] | undefined;
        const changed = nested && items?.length ? {...reading, items: [{...items[0], [key]: value}, ...items.slice(1)]}
          : {...reading, [key]: value};
        if (reading.kind === 'goal') { expect(TurnIntentSchema.parse(changed)).toStrictEqual({kind: 'goal'}); return; }
        expect(TurnIntentSchema.safeParse(changed).success).toBe(false);
      }), pbtParams({seedOffset: 702, numRuns: 300}));
  });

  test('a reference, number, clock, day, enum or quote outside its form is rejected', () => {
    fc.assert(fc.property(corruptedArb, ({reading}) => {
      expect(TurnIntentSchema.safeParse(reading).success, JSON.stringify(reading)).toBe(false);
    }), pbtParams({seedOffset: 703, numRuns: 400}));
  });
});

// checkProgress. Each claim names a task and quotes the message; the text never contains the marker, so a
// quote or label with the marker is not in the message. Whitespace and letter case do not matter when quoting.
const MARK = '※';
const plain = (text: string) => text.replace(/\s+/g, '').toLowerCase();
const inText = (text: string, part: string) => plain(text).includes(plain(part));
const fragmentArb = fc.array(fc.constantFrom('联', '调', '脚', '本', '完', '成', '还', '要', 'A', 'b', ' '), {minLength: 1, maxLength: 5})
  .map(chars => chars.join('')).filter(text => text.trim() !== '');
const ids = ['0', '1', '2'];
const taskArb = (id: string) => fc.record({
  version: fc.integer({min: 1, max: 5}), progress: progressValueArb,
  remaining: fc.option(fc.constantFrom(0, 15, 30), {nil: undefined}), actual: fc.option(fc.constantFrom(30, 60), {nil: undefined}),
}).map((v): LocalTask => ({
  id, title: '任务' + id, version: v.version, progress: v.progress, pending: true,
  remainingMinutes: v.progress === 'done' ? 0 : v.remaining, actualMinutes: v.actual,
}));
const pieceArb = fc.record({quoted: fc.oneof({weight: 4, arbitrary: fc.constant(true)}, {weight: 1, arbitrary: fc.constant(false)}),
  pick: fc.nat(), respell: fc.boolean()});
type Piece = {quoted: boolean; pick: number; respell: boolean};
const scenarioArb = fc.record({
  tasks: fc.tuple(taskArb('0'), taskArb('1'), taskArb('2')),
  fragments: fc.array(fragmentArb, {minLength: 1, maxLength: 5}),
  claims: fc.array(fc.record({
    task: fc.nat({max: 2}), quote: pieceArb,
    progress: fc.option(progressValueArb, {nil: undefined}),
    actualMinutes: fc.option(fc.constantFrom(0, 30, 60), {nil: undefined}),
    remainingMinutes: fc.option(fc.constantFrom(0, 15, 30), {nil: undefined}),
    remainingWork: fc.option(pieceArb, {nil: undefined}),
  }), {maxLength: 5}),
  ask: fc.option(fc.subarray(ids), {nil: undefined}),
  reopenable: fc.subarray(ids),
  order: fc.array(fc.nat(), {minLength: 5, maxLength: 5}),
}).map(v => {
  const text = v.fragments.join('，');
  // A quoted piece may differ from the message only in spacing and letter case.
  const piece = ({quoted, pick, respell}: Piece) => {
    const base = v.fragments[pick % v.fragments.length];
    const spelled = respell ? base.split('').join(' ').toUpperCase() : base;
    return quoted ? spelled : spelled + MARK;
  };
  const claims: ProgressClaim[] = v.claims.map(c => ({
    task: v.tasks[c.task], quote: piece(c.quote), progress: c.progress, actualMinutes: c.actualMinutes,
    remainingMinutes: c.remainingMinutes, remainingWork: c.remainingWork && piece(c.remainingWork),
  }));
  const ask = v.ask && {question: '请确认这些任务的进度？', tasks: v.tasks.filter(t => v.ask!.includes(t.id))};
  // Another order of the same claims.
  const shuffled = claims.map((claim, i) => ({claim, rank: v.order[i] ?? i})).sort((a, b) => a.rank - b.rank).map(x => x.claim);
  return {text, tasks: v.tasks, claims, shuffled, ask, reopenable: v.reopenable};
});

describe('progress check', () => {
  test('decision 1: only quoted, uncontested claims are recorded; doubt, contradiction and reopening ask first', () => {
    fc.assert(fc.property(scenarioArb, ({text, tasks, claims, ask, reopenable}) => {
      const result = checkProgress(text, claims, ask, reopenable);
      const clarify = new Set(result.clarifyIds ?? []);
      expect(new Set(result.changes.map(c => c.id)).size).toBe(result.changes.length);
      // Never silent: something is recorded or a question is asked, and a doubted task always has a question.
      expect(result.changes.length > 0 || result.question !== undefined).toBe(true);
      if (clarify.size) expect(result.question).toBeDefined();
      if (ask) {
        expect(result.question).toContain(ask.question);
        for (const task of ask.tasks) expect(clarify.has(task.id)).toBe(true);
      }
      for (const task of tasks) {
        const own = claims.filter(c => c.task.id === task.id);
        const quoted = own.filter(c => inText(text, c.quote));
        const values = <K extends 'progress' | 'actualMinutes' | 'remainingMinutes' | 'remainingWork'>(key: K) =>
          new Set(quoted.map(c => c[key]).filter(value => value !== undefined &&
            (key !== 'remainingWork' || inText(text, value as string))));
        const stated = {progress: values('progress'), actual: values('actualMinutes'), remaining: values('remainingMinutes'),
          work: values('remainingWork')};
        const contested = Object.values(stated).some(set => set.size > 1);
        const asked = !!ask?.tasks.some(t => t.id === task.id);
        const unquoted = own.length > quoted.length;
        if (unquoted || contested) expect(clarify.has(task.id), 'doubted task ' + task.id).toBe(true);
        const change = result.changes.find(c => c.id === task.id);
        if (!change) continue;
        expect(quoted.length).toBeGreaterThan(0);
        expect([change.version, change.title]).toEqual([task.version, task.title]);
        // Each recorded value was stated by every quoted claim that mentions it, or follows from the rules.
        if (change.progress !== undefined) {
          expect(stated.progress.size === 1 ? stated.progress.has(change.progress) :
            stated.progress.size === 0 && change.progress === 'partial' && (change.remainingMinutes ?? 0) > 0).toBe(true);
        }
        if (change.actualMinutes != null) expect([...stated.actual]).toEqual([change.actualMinutes]);
        if (change.remainingWork !== undefined) expect([...stated.work]).toEqual([change.remainingWork]);
        if (change.remainingMinutes != null && !(change.remainingMinutes === 0 && change.progress === 'done')) {
          expect([...stated.remaining]).toEqual([change.remainingMinutes]);
        }
        if (change.progress === 'done') expect(change.remainingMinutes).toBe(0);
        expect(change.progress === 'not-started' && (change.actualMinutes ?? 0) > 0).toBe(false);
        // An open question never completes a task, keeps a remaining estimate or touches finished work.
        if (asked || unquoted || contested) {
          expect(task.progress).not.toBe('done');
          expect(change.progress).not.toBe('done');
          expect(change.remainingWork).toBeUndefined();
          expect(typeof change.remainingMinutes).not.toBe('number');
        }
        // Finished work reopens only when the last question asked about it.
        if (task.progress === 'done' && !reopenable.includes(task.id)) {
          expect(change.progress === undefined || change.progress === 'done').toBe(true);
          expect(change.remainingMinutes === undefined || change.remainingMinutes === 0).toBe(true);
        }
      }
    }), pbtParams({seedOffset: 711, numRuns: 400}));
  });

  test('the order of the claims does not change what is recorded or asked about', () => {
    fc.assert(fc.property(scenarioArb, ({text, claims, shuffled, ask, reopenable}) => {
      const a = checkProgress(text, claims, ask, reopenable);
      const b = checkProgress(text, shuffled, ask, reopenable);
      const byId = (r: typeof a) => [...r.changes].sort((x, y) => x.id.localeCompare(y.id));
      expect(byId(b)).toEqual(byId(a));
      expect(new Set(b.clarifyIds)).toEqual(new Set(a.clarifyIds));
      expect(b.question === undefined).toBe(a.question === undefined);
    }), pbtParams({seedOffset: 712, numRuns: 400}));
  });

  test('REVIEW-02: one clear quoted claim per task is recorded as stated', () => {
    const clearArb = fc.record({
      progress: fc.option(fc.constantFrom('partial' as const, 'unknown' as const, 'done' as const), {nil: undefined}),
      actualMinutes: fc.option(fc.constantFrom(0, 30, 60), {nil: undefined}),
      remainingMinutes: fc.option(fc.constantFrom(15, 30), {nil: undefined}),
    }).filter(c => c.progress !== undefined || c.actualMinutes !== undefined || c.remainingMinutes !== undefined);
    fc.assert(fc.property(fc.tuple(clearArb, clearArb, clearArb), fc.boolean(), (fields, partly) => {
      const tasks = ids.map((id): LocalTask => ({id, title: '任务' + id, version: 2, progress: partly ? 'partial' : 'unknown', pending: true}));
      const text = '第一项，第二项，第三项';
      const claims = tasks.map((task, i) => ({task, quote: text.split('，')[i], ...fields[i]}));
      const result = checkProgress(text, claims);
      const expected = tasks.flatMap((task, i) => {
        const {progress, actualMinutes, remainingMinutes} = fields[i];
        // Completion with time still left is a contradiction.
        if (progress === 'done' && remainingMinutes) return [];
        const recorded = progress ?? (remainingMinutes && actualMinutes ? 'partial' : undefined);
        return [{id: task.id, version: 2, title: task.title,
          ...recorded ? {progress: recorded} : {},
          ...actualMinutes !== undefined ? {actualMinutes} : {},
          ...progress === 'done' ? {remainingMinutes: 0} : remainingMinutes !== undefined ? {remainingMinutes} : {}}];
      });
      expect(result.changes).toEqual(expected);
      expect(result.clarifyIds).toEqual(expected.length < 3 ? tasks.filter(t => !expected.some(e => e.id === t.id)).map(t => t.id) : undefined);
    }), pbtParams({seedOffset: 713, numRuns: 200}));
  });

  test('decision 1: finished work reopens on an answer to the question about it, and only then', () => {
    fc.assert(fc.property(fc.constantFrom('partial' as const, 'unknown' as const, 'not-started' as const),
      fc.option(fc.constantFrom(15, 30), {nil: undefined}), fc.boolean(), (progress, remainingMinutes, answering) => {
        const task: LocalTask = {id: '0', title: '接口联调', version: 3, progress: 'done', remainingMinutes: 0, pending: false};
        const result = checkProgress('其实还没做完', [{task, quote: '其实还没做完', progress, remainingMinutes}], undefined,
          answering ? ['0'] : []);
        if (!answering) {
          expect(result.changes).toEqual([]);
          expect(result).toMatchObject({question: expect.stringContaining('之前已完成'), clarifyIds: ['0']});
          return;
        }
        expect(result.changes).toEqual([{id: '0', version: 3, title: '接口联调', progress, remainingMinutes: remainingMinutes ?? null}]);
        expect(result.question).toBeUndefined();
      }), pbtParams({seedOffset: 714, numRuns: 60}));
  });
});
