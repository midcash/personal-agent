import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {fixtures} from '../../adapters/console-model.ts';
import {DEFAULT_TIME_ZONE} from '../../core/calendar-time.ts';
import type {CreateUserEventInput} from '../../adapters/local-calendar.ts';
import type {Plan} from '../../core/planning.ts';

type FixtureTarget = {
  createEvent(input: CreateUserEventInput): unknown;
  latest(): Plan | undefined;
  deliver(text: string, eventId: string): Promise<unknown>;
};

export const Scenario = z.enum(['GOAL-01', 'CAL-01', 'CAL-03', 'PREF-01']);
export const initialTime = '2026-12-15T09:20:00+08:00';

export function insertConflict(s: FixtureTarget) {
  const plan = s.latest();
  if (plan?.status !== 'offered') return false;
  const slot = plan.changes[0];
  s.createEvent({
    id: randomUUID(),
    title: '临时会议',
    timeZone: DEFAULT_TIME_ZONE,
    start: slot.start,
    end: slot.end,
    locked: true,
  });
  return true;
}

export async function loadScenario(s: FixtureTarget, name: z.infer<typeof Scenario>) {
  if (name.startsWith('CAL')) {
    for (const [day, start, end, title] of [
      ['14', '09:00', '10:00', '项目周会'],
      ['15', '10:45', '12:00', '团队同步'],
      ['15', '14:15', '15:45', '产品评审'],
      ['16', '10:15', '12:00', '设计评审'],
      ['16', '15:00', '17:15', '技术分享'],
      ['17', '14:00', '15:15', '客户访谈'],
      ['18', '16:00', '17:30', '正式演示'],
      ['20', '10:00', '11:30', '羽毛球'],
    ]) {
      const stamp = (time: string) => '2026-12-' + day + 'T' + time + ':00+08:00';
      s.createEvent({
        id: randomUUID(),
        title,
        start: stamp(start),
        end: stamp(end),
        timeZone: DEFAULT_TIME_ZONE,
        locked: true,
      });
    }
  }
  await s.deliver(fixtures[name], randomUUID());
  if (name === 'CAL-03' && !insertConflict(s)) throw new Error('Expected initial proposal');
}
