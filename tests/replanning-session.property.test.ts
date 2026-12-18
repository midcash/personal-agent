import fc from 'fast-check';
import {describe, expect, test} from 'vitest';
import {CalendarError} from '../src/core/calendar-port.ts';
import type {TurnInput} from '../src/core/turn-intent.ts';
import {replanningHarness, type ReplanningHarness, type Script} from './replanning-harness.ts';
import {pbtParams} from './pbt-config.ts';

// The conversation state across turns: open overlap prompts, the one offered adjustment, the last question
// and recorded turns. The model's readings are scripted; nothing here confirms, so the calendar never changes.

type Turn = {text: string; eventId: string; reply: unknown};
type Model = {overlaps: {runId: string; eventId: string}[]; offered?: string; focus: string | null; calls: number; last?: Turn; seq: number};
type Cmd = fc.AsyncCommand<Model, ReplanningHarness>;
const command = (label: string, run: (m: Model, h: ReplanningHarness) => Promise<void>): Cmd =>
  ({check: () => true, run, toString: () => label});
const START = Date.parse('2026-12-18T09:00:00+08:00');
const at = (time: string) => '2026-12-18T' + time + ':00+08:00';
const OWNER = [
  {title: '接口联调', start: at('14:00'), end: at('14:45'), locked: false},
  {title: '会议', start: at('14:15'), end: at('15:00'), locked: true},
  {title: '整理脚本', start: at('15:30'), end: at('16:00'), locked: false},
];

async function verify(m: Model, h: ReplanningHarness, agenda: string) {
  const state = JSON.parse(h.store.getMeta('interaction') ?? '{"overlaps":[],"focus":null}');
  expect(state.overlaps).toEqual(m.overlaps);
  expect(state.focus?.question ?? null).toBe(m.focus);
  expect(h.session.plans().filter(p => p.status === 'offered').map(p => p.id)).toEqual(m.offered ? [m.offered] : []);
  expect(h.inputs).toHaveLength(m.calls);
  expect(JSON.stringify(h.calendar.agenda().events)).toBe(agenda);
}

/** One interpreted chat turn. The model sees the open overlap and question, and the turn consumes the question. */
async function chat(m: Model, h: ReplanningHarness, text: string, script: Script) {
  const eventId = 'm' + m.seq++;
  const reply = await h.say(text, script, eventId);
  expect(h.inputs.at(-1)).toMatchObject({overlap: m.overlaps.length > 0, focus: m.focus});
  m.calls++;
  m.focus = null;
  m.last = {text, eventId, reply};
  return reply;
}
// A proposal or a refusal from the planner replaces whatever adjustment was on offer.
const offer = (m: Model, reply: {adjustment?: string} | undefined) => { m.offered = reply?.adjustment; };

const commands = (agenda: () => string) => {
  const check = (m: Model, h: ReplanningHarness) => verify(m, h, agenda());
  return [
    // The owner saved an overlapping event and was asked whether to help.
    fc.nat().map(pick => command('notice #' + pick, async (m, h) => {
      const events = h.calendar.agenda().events;
      const runId = 'run' + m.seq++;
      const eventId = events[pick % events.length].id;
      h.session.noticeOverlap(runId, eventId);
      m.overlaps.push({runId, eventId});
      await check(m, h);
    })),
    // "Keep it" answers the newest overlap prompt first, then the offered adjustment.
    fc.constant(command('keep', async (m, h) => {
      const open = m.overlaps.at(-1);
      const reply = await chat(m, h, '暂时不用', {kind: 'keep'});
      if (open) {
        expect(reply).toMatchObject({kind: 'overlap', resolved: true, overlapReply: {runId: open.runId}});
        m.overlaps.pop();
      } else {
        expect(reply).toMatchObject({kind: 'adjustment', text: '已保留原安排。'});
        m.offered = undefined;
      }
      await check(m, h);
    })),
    // "Help me adjust" answers the newest overlap prompt with a suggestion, never a write.
    fc.constant(command('adjust', async (m, h) => {
      const open = m.overlaps.at(-1);
      const reply = await chat(m, h, '帮我调整', {kind: 'overlap'});
      if (open) {
        expect(reply).toMatchObject({overlapReply: {runId: open.runId}});
        m.overlaps.pop();
        offer(m, reply);
      } else expect(reply).toMatchObject({text: '当前没有等待处理的重叠日程。'});
      await check(m, h);
    })),
    // A prompt answered by its button cannot be answered again; a retried click replays the same reply.
    fc.tuple(fc.nat(), fc.constantFrom('keep' as const, 'adjust' as const)).map(([pick, choice]) => command('button ' + choice, async (m, h) => {
      if (!m.overlaps.length) {
        expect(h.session.resolveOverlap('missing', choice)).toBeUndefined();
        return check(m, h);
      }
      const [open] = m.overlaps.splice(pick % m.overlaps.length, 1);
      const reply = h.session.resolveOverlap(open.runId, choice);
      expect(reply).toMatchObject({overlapReply: {runId: open.runId}});
      if (choice === 'adjust') offer(m, reply);
      expect(h.session.resolveOverlap(open.runId, choice)).toEqual(reply);
      await check(m, h);
    })),
    // Moving an event to tomorrow offers a new adjustment and retires the previous one.
    fc.tuple(fc.constantFrom('接口联调', '整理脚本'), fc.constantFrom('10:00', '15:00', '21:00')).map(([title, time]) =>
      command('move ' + title + ' ' + time, async (m, h) => {
        const reading = (input: TurnInput) => ({kind: 'shift', event: input.events.find(e => e.title === title)?.ref ?? 'e99', day: '明天', time});
        offer(m, await chat(m, h, '把' + title + '改到明天 ' + time, reading));
        await check(m, h);
      })),
    // An open question lasts exactly one interpreted turn.
    fc.constant(command('ask', async (m, h) => {
      const reply = await chat(m, h, '那个改一下', {kind: 'ask', question: '你想调整哪一项？'});
      expect(reply).toMatchObject({text: '你想调整哪一项？'});
      m.focus = '你想调整哪一项？';
      await check(m, h);
    })),
    // A new goal goes to planning and leaves the adjustment and overlaps as they are.
    fc.constant(command('goal', async (m, h) => {
      expect(await chat(m, h, '周五前完成作业', {kind: 'goal'})).toBeUndefined();
      await check(m, h);
    })),
    // REC-01: a redelivered message replays its recorded reply without reading it again; other content is refused.
    fc.constant(command('replay', async (m, h) => {
      const last = m.last;
      if (!last || last.reply === undefined) return check(m, h);
      expect(await h.say(last.text, undefined, last.eventId)).toEqual(last.reply);
      await expect(h.say(last.text + '吗', undefined, last.eventId)).rejects.toBeInstanceOf(CalendarError);
      await check(m, h);
    })),
    fc.integer({min: 1, max: 10}).map(hours => command('advance ' + hours + 'h', async (m, h) => {
      h.clock.ms += hours * 3_600_000;
      await check(m, h);
    })),
    fc.constant(command('restart', async (m, h) => {
      h.restart();
      await check(m, h);
    })),
  ];
};

describe('replanning conversation model', () => {
  test('C-23/REC-01/REC-04: overlap prompts come first, one offer stands, a question lasts one turn, and turns replay', async () => {
    let agenda = '';
    const cmds = fc.commands(commands(() => agenda), {maxCommands: 25});
    await fc.assert(fc.asyncProperty(cmds, async list => {
      const h = replanningHarness(START);
      try {
        OWNER.forEach((e, i) => h.calendar.change({requestId: 'owner' + i, action: 'save', ...e, newTask: e.title}));
        agenda = JSON.stringify(h.calendar.agenda().events);
        await fc.asyncModelRun(() => ({model: {overlaps: [], focus: null, calls: 0, seq: 0}, real: h}), list);
      } finally {
        h.dispose();
      }
    }), pbtParams({seedOffset: 901, stateful: true}));
  }, 60_000);
});
