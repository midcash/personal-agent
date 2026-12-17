import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {expect, onTestFinished, test} from 'vitest';
import {instant} from '../src/core/calendar-time.ts';
import {createReviewClock} from '../src/control-plane/review-clock.ts';
import {startChronoMindHost, type ChronoMindHost} from '../src/runtime/host.ts';

const stamp = (local: string) => instant(local + ':00+08:00');

async function fixture(start = '2026-12-31T21:00') {
  const data = mkdtempSync(join(tmpdir(), 'cm-review-'));
  let now = stamp(start);
  let host: ChronoMindHost;
  async function open() {
    host = await startChronoMindHost({data, port: 0, mode: 'offline'}, {now: () => now});
    return createReviewClock(host);
  }
  onTestFinished(async () => {
    await host.close();
    rmSync(data, {recursive: true, force: true});
  });
  return {
    clock: await open(),
    setTime(local: string) { now = stamp(local); },
    async restart(local: string) {
      await host.close();
      now = stamp(local);
      return open();
    },
    get host() {return host;},
  };
}

test('REC-05: daily alarm survives restart and simultaneous ticks publish once, without LLM input', async () => {
  const f = await fixture();
  expect(f.clock.time()).toBeNull();
  expect(await f.clock.tick()).toEqual([]);
  await f.clock.set('22:00');
  const restored = await f.restart('2026-12-31T21:59');
  expect(restored.time()).toBe('22:00');
  expect(await restored.tick()).toEqual([]);
  f.setTime('2026-12-31T22:00');
  const deliveries = (await Promise.all([restored.tick(), restored.tick()])).flat();
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]).toMatchObject({kind:'review', at:'2026-12-31T22:00:00.000+08:00'});
  expect(f.host.counts).toEqual({model:0, tool:0});
  const after = await f.restart('2027-01-01T08:00');
  expect(after.messages()).toEqual(deliveries);
  expect(after.nextDue()).toBe(stamp('2027-01-01T22:00'));
  expect(await after.tick()).toEqual([]);
  f.setTime('2027-01-01T22:00');
  expect(await after.tick()).toHaveLength(1);
  expect(after.messages()).toHaveLength(2);
});

test('REC-05: a wake committed before the Console stopped still publishes one reminder', async () => {
  const f = await fixture();
  await f.clock.set('22:00');
  const [alarm] = (await f.host.harness.inspect(ctx)).tasks;
  f.setTime('2026-12-31T22:00');
  const fired = await f.host.harness.waitForTask(alarm.record.id, ctx);
  expect(fired.state.outcome.status).toBe('completed');
  expect(f.clock.messages()).toHaveLength(0);
  const recovered = await f.restart('2026-12-31T22:01');
  expect(await recovered.tick()).toHaveLength(1);
  expect(await recovered.tick()).toHaveLength(0);
  expect(recovered.messages()).toHaveLength(1);
});

test.each([
  ['2026-12-31T23:00','2026-12-31','2027-01-01T22:00'],
  ['2027-01-01T09:00','2026-12-31','2027-01-01T22:00'],
  ['2027-01-03T09:00','2026-12-31 至 2027-01-02','2027-01-03T22:00'],
  ['2027-01-03T23:00','2026-12-31 至 2027-01-03','2027-01-04T22:00'],
])('REVIEW-03: recovering at %s delivers one notice only for elapsed dates', async (time, range, next) => {
  const f = await fixture();
  await f.clock.set('22:00');
  const recovered = await f.restart(time);
  const messages = await recovered.tick();
  expect(messages).toHaveLength(1);
  expect(messages[0].text).toContain(range);
  expect(recovered.nextDue()).toBe(stamp(next));
  const again = await f.restart(time);
  expect(await again.tick()).toEqual([]);
  expect(again.messages()).toEqual(messages);
});

test('REC-05: replacing and disabling alarms never replays a retired or delivered date', async () => {
  const f = await fixture('2026-12-31T22:01');
  await expect(f.clock.set('24:00')).rejects.toThrow();
  await f.clock.set('22:00');
  expect(f.clock.nextDue()).toBe(stamp('2027-01-01T22:00'));
  await f.clock.set('22:20');
  await f.clock.set('22:30');
  f.setTime('2026-12-31T22:20');
  expect(await f.clock.tick()).toEqual([]);
  f.setTime('2026-12-31T22:30');
  expect(await f.clock.tick()).toHaveLength(1);
  await f.clock.set('23:00');
  expect(f.clock.nextDue()).toBe(stamp('2027-01-01T23:00'));
  f.setTime('2026-12-30T20:00');
  await f.clock.set(null);
  await f.clock.set('21:30');
  expect(f.clock.nextDue()).toBe(stamp('2027-01-01T21:30'));
  await f.clock.set(null);
  const disabled = await f.restart('2027-01-04T22:00');
  expect(disabled.time()).toBeNull();
  expect(disabled.nextDue()).toBeUndefined();
  expect(await disabled.tick()).toEqual([]);
  expect(disabled.messages()).toHaveLength(1);
});
