import {randomUUID} from 'node:crypto';
import {z} from 'zod';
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
const fixtures = {
  'GOAL-01': '我想准备一次 RAG 项目的面试演示。',
  'CAL-01': '周五 16:00 前完成 RAG 项目演示准备，安排联调、讲稿和两次演练，每天最多 2 小时。',
  'CAL-03': '周五 16:00 前完成 RAG 项目演示准备。',
  'PREF-01': '周五 18:00 前学习向量检索。我喜欢先看术语表，22:00 到 10:30 勿扰，每天最多 90 分钟。',
};

export function insertConflict(s: FixtureTarget) {
  const plan = s.latest();
  if (plan?.status !== 'offered') return false;
  const slot = plan.slots[0];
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
