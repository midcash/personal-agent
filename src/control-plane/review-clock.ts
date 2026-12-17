import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {defineDoc, type Harness, type TaskId, type Tx} from '@earendil-works/pi-durable';
import {addDays, instant, nowInDefaultZone} from '../core/calendar-time.ts';
import type {Exchange} from '../core/console-contracts.ts';
import {StudyAlarmTask} from './foundation-agent.ts';

type Alarm = {id: TaskId<string>; until: number; time: string};
type Delivery = {from: string; through: string; at: string};
type Schedule = {alarm: Alarm | null; deliveries: Delivery[]};

// A receipt from StudyAlarmTask wakes the Console. The same durable commit that
// publishes a reminder replaces its alarm, including when catching up after downtime.
const ReviewSchedule = defineDoc<Schedule>({
  kind: 'chronomind.review-schedule',
  scope: 'session',
  version: 1,
  initial: () => ({alarm: null, deliveries: []}),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

const dayOf = (ms: number) => nowInDefaultZone(ms).slice(0, 10);
const due = (day: string, time: string) => instant(day + 'T' + time + ':00+08:00');

function message({from, through, at}: Delivery): Exchange {
  const range = from === through ? from : from + ' 至 ' + through;
  const text = from === at.slice(0, 10)
    ? '到复盘时间了，一起回顾 ' + from + ' 的安排吧。'
    : '错过了 ' + range + ' 的复盘。可以一起核对仍会影响后续安排的事项。';
  return {kind: 'review', runId: 'review-' + from, reviewFrom: from, reviewThrough: through, at, text, user: '',
    outcome: 'review', elapsedMs: 0, writes: 0, verified: 0};
}

export async function createReviewClock({harness, now}: {harness: Harness; now: () => number}) {
  const root = await harness.root(ctx);
  const read = () => harness.snapshot(ReviewSchedule, ctx);
  let state = await read();
  if (state?.alarm) harness.resume();

  async function arm(tx: Tx, day: string, time: string): Promise<Alarm> {
    const until = due(day, time);
    const id = await tx.createTask(StudyAlarmTask, {
      taskKey: 'review-' + day, conversationId: root.id, until,
    }, {ownership: {kind: 'conversation'}, background: true});
    return {id, until, time};
  }

  async function set(time: string | null) {
    if (time !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('复盘时间格式无效');
    const retired = await root.commit(async tx => {
      const schedule = await tx.doc(ReviewSchedule);
      if ((schedule.alarm?.time ?? null) === time) return;
      const previous = schedule.alarm?.id;
      if (time === null) {
        schedule.alarm = null;
      } else {
        const ms = now();
        const today = dayOf(ms);
        const next = due(today, time) < ms ? addDays(today, 1) : today;
        const last = schedule.deliveries.at(-1)?.through;
        schedule.alarm = await arm(tx, last && last >= next ? addDays(last, 1) : next, time);
      }
      return previous;
    }, ctx);
    state = await read();
    if (state?.alarm) harness.resume();
    // The previous task is no longer authoritative even if this process dies before abort.
    if (retired !== undefined) await harness.abortTask(retired, ctx);
  }

  async function tick(): Promise<Exchange[]> {
    const alarm = state?.alarm;
    if (!alarm || now() < alarm.until) return [];
    // waitForTask also kicks due sleepers when the simulated clock jumps.
    const task = await harness.waitForTask(alarm.id, ctx);
    const delivery = await root.commit(async tx => {
      const schedule = await tx.doc(ReviewSchedule);
      if (schedule.alarm?.id !== alarm.id) return;
      if (task.state.outcome.status !== 'completed') throw new Error('复盘定时任务未成功唤醒');
      const ms = now();
      if (ms < alarm.until) return;
      const today = dayOf(ms);
      const through = due(today, alarm.time) <= ms ? today : addDays(today, -1);
      const item = {from: dayOf(alarm.until), through, at: nowInDefaultZone(ms)};
      schedule.deliveries.push(item);
      schedule.alarm = await arm(tx, addDays(through, 1), alarm.time);
      return item;
    }, ctx);
    state = await read();
    return delivery ? [message(delivery)] : [];
  }

  return {
    time: () => state?.alarm?.time ?? null,
    nextDue: () => state?.alarm?.until,
    messages: () => state?.deliveries.map(message) ?? [],
    set, tick,
  };
}
