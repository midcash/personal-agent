import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, test} from 'vitest';
import fc from 'fast-check';
import {createReviewClock} from '../src/control-plane/review-clock.ts';
import {startChronoMindHost, type ChronoMindHost} from '../src/runtime/host.ts';
import {pbtParams} from './pbt-config.ts';

// REVIEW-01/REVIEW-03/REC-05 as a model: every elapsed review date is announced once, in order,
// missed dates merge into one notice, and nothing is repeated or announced early across restarts.

const MINUTE = 60_000;
const DAY = 86_400_000;
const ZONE = 8 * 3_600_000;
const iso = (ms: number) => new Date(ms + ZONE).toISOString().replace('Z', '+08:00');
const localDate = (ms: number) => new Date(ms + ZONE).toISOString().slice(0, 10);
const due = (date: string, time: string) => Date.parse(date + 'T' + time + ':00+08:00');
const nextDate = (date: string, days = 1) => localDate(due(date, '00:00') + days * DAY);

type Clock = Awaited<ReturnType<typeof createReviewClock>>;
type Real = {host: ChronoMindHost; clock: Clock; data: string; now: {ms: number}};
type Delivery = {from: string; through: string; at: string; time: string};
type Model = {
  now: {ms: number};
  time: string | null;
  /** First date the current time may announce: the first review at or after it was set. */
  first: string | undefined;
  delivered: Delivery[];
};

/** The earliest date not yet announced whose review falls at or after the setting time. */
function nextReview(m: Model) {
  if (m.time === null || m.first === undefined) return;
  const last = m.delivered.at(-1)?.through;
  return last !== undefined && last >= m.first ? nextDate(last) : m.first;
}

/** The latest date whose review time has passed. */
function lastElapsed(m: Model, time: string) {
  const today = localDate(m.now.ms);
  return due(today, time) <= m.now.ms ? today : nextDate(today, -1);
}

function text(d: Omit<Delivery, 'time'>) {
  return d.from === d.at.slice(0, 10)
    ? '到复盘时间了，一起回顾 ' + d.from + ' 的安排吧。'
    : '错过了 ' + (d.from === d.through ? d.from : d.from + ' 至 ' + d.through) + ' 的复盘。可以一起核对仍会影响后续安排的事项。';
}

function verify(m: Model, r: Real) {
  const messages = r.clock.messages();
  expect(messages.map(({reviewFrom, reviewThrough, at}) => ({reviewFrom, reviewThrough, at})))
    .toEqual(m.delivered.map(d => ({reviewFrom: d.from, reviewThrough: d.through, at: d.at})));
  for (const [i, message] of messages.entries()) {
    const d = m.delivered[i];
    expect(message).toMatchObject({kind: 'review', runId: 'review-' + d.from, text: text(d), outcome: 'review'});
    // Never early: the last covered date's review had passed when the notice was sent.
    expect(due(d.through, d.time)).toBeLessThanOrEqual(Date.parse(d.at));
    expect(d.from <= d.through).toBe(true);
    if (i > 0) expect(m.delivered[i - 1].through < d.from).toBe(true);
  }
  expect(r.clock.time()).toBe(m.time);
  const next = nextReview(m);
  expect(r.clock.nextDue()).toBe(next === undefined ? undefined : due(next, m.time!));
  expect(r.host.counts.model).toBe(0);
}

async function open(r: Real) {
  r.host = await startChronoMindHost({data: r.data, port: 0, mode: 'offline'}, {now: () => r.now.ms});
  r.clock = await createReviewClock(r.host);
}

type Cmd = fc.AsyncCommand<Model, Real>;
const command = (label: string, run: (m: Model, r: Real) => Promise<void>): Cmd => ({check: () => true, run, toString: () => label});

const timeArb = fc.oneof(
  fc.constantFrom('22:00', '23:59', '00:00', '08:30'),
  fc.tuple(fc.integer({min: 0, max: 23}), fc.integer({min: 0, max: 59}))
    .map(([h, m]) => String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0')),
);

async function setTime(m: Model, r: Real, time: string | null) {
  await r.clock.set(time);
  if (time !== m.time) {
    m.time = time;
    m.first = time === null ? undefined : due(localDate(m.now.ms), time) >= m.now.ms ? localDate(m.now.ms) : nextDate(localDate(m.now.ms));
  }
  verify(m, r);
}
const set = fc.option(timeArb, {nil: null, freq: 6}).map(time => command('set ' + time, (m, r) => setTime(m, r, time)));

// Short waits, an evening, or several days of downtime.
const advance = fc.oneof(
  fc.integer({min: 1, max: 90}),
  fc.integer({min: 2, max: 30}).map(h => h * 60),
  fc.integer({min: 1, max: 4}).map(d => d * 1440 + 7),
).map(minutes => command('advance ' + minutes + 'min', async (m, r) => {
  m.now.ms += minutes * MINUTE;
  r.now.ms = m.now.ms;
  verify(m, r);
}));

// Development mode may also set the simulated clock back. Nothing may repeat or fire early.
const rewind = fc.integer({min: 1, max: 48}).map(hours => command('rewind ' + hours + 'h', async (m, r) => {
  m.now.ms -= hours * 60 * MINUTE;
  r.now.ms = m.now.ms;
  verify(m, r);
}));

function expectTick(m: Model, delivered: unknown[]) {
  const from = nextReview(m);
  const through = m.time === null ? undefined : lastElapsed(m, m.time);
  if (from === undefined || through === undefined || from > through) {
    expect(delivered).toEqual([]);
    return;
  }
  // Missed dates merge into one notice.
  expect(delivered).toHaveLength(1);
  m.delivered.push({from, through, at: iso(m.now.ms), time: m.time!});
}

const tick = fc.boolean().map(twice => command(twice ? 'tick twice at once' : 'tick', async (m, r) => {
  const delivered = twice ? (await Promise.all([r.clock.tick(), r.clock.tick()])).flat() : await r.clock.tick();
  expectTick(m, delivered);
  verify(m, r);
}));

const restart = fc.constant(command('restart', async (m, r) => {
  await r.host.close();
  await open(r);
  verify(m, r);
}));

describe('review clock model', () => {
  test('REVIEW-01/REVIEW-03/REC-05: each elapsed review date is announced once, merged after downtime, and never early or repeated', async () => {
    const commands = fc.commands([set, advance, advance, advance, rewind, tick, tick, tick, restart], {maxCommands: 18, size: 'max'});
    const startArb = fc.integer({min: 0, max: 365 * 24 * 4}).map(q => Date.parse('2026-12-01T00:00:00+08:00') + q * 15 * MINUTE);
    await fc.assert(fc.asyncProperty(startArb, timeArb, commands, async (start, initial, cmds) => {
      const data = mkdtempSync(join(tmpdir(), 'cm-review-model-'));
      const now = {ms: start};
      const real = {data, now} as Real;
      try {
        await open(real);
        const model: Model = {now: {ms: start}, time: null, first: undefined, delivered: []};
        await setTime(model, real, initial);
        await fc.asyncModelRun(() => ({model, real}), cmds);
      } finally {
        await real.host?.close();
        rmSync(data, {recursive: true, force: true});
      }
    }), pbtParams({seedOffset: 601, stateful: true, numRuns: 100}));
  }, 120_000);
});
