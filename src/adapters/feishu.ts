import {randomUUID} from 'node:crypto';
import {Client, defaultHttpInstance, EventDispatcher, WSClient} from '@larksuiteoapi/node-sdk';
import {z} from 'zod';
import {DEFAULT_TIME_ZONE, instant, nowInDefaultZone, range} from '../core/calendar-time.ts';
import type {Plan} from '../core/planning.ts';
import type {PlanningInput, PlanningReply} from '../core/planning-channel.ts';
import type {PlanningCalendar} from '../core/ports.ts';
import type {CalendarEvent} from '../core/schemas.ts';

// The SDK treats LoggerLevel.fatal (0) as unset. Never print raw provider diagnostics.
const discard = () => {};
const logger = {error: discard, warn: discard, info: discard, debug: discard, trace: discard};

export interface FeishuOptions {
  appId: string;
  appSecret: string;
  owner: string;
  calendarId: string;
}

export function feishuConfig(env: Record<string, string | undefined>): FeishuOptions {
  const calendarId = env.FEISHU_CALENDAR_ID || env.FEISHU_STUDY_CALENDAR_ID;
  if (env.FEISHU_STUDY_CALENDAR_ID && calendarId !== env.FEISHU_STUDY_CALENDAR_ID) {
    throw new Error('Conflicting Feishu calendars');
  }
  return z.object({
    appId: z.string().trim().min(1), appSecret: z.string().trim().min(1),
    owner: z.string().regex(/^ou_[\w-]+$/), calendarId: z.string().regex(/^[\w.@-]+$/),
  }).parse({appId: env.FEISHU_APP_ID, appSecret: env.FEISHU_APP_SECRET, owner: env.FEISHU_OWNER_OPEN_ID, calendarId});
}

function dataOf<T>(result: {code?: number; data?: T}): T {
  if (result.code !== 0 || !result.data) throw new Error('Feishu request failed');
  return result.data;
}

const seconds = (iso: string) => String(Math.floor(instant(iso) / 1000));
function eventTime(time?: {timestamp?: string; date?: string}) {
  if (time?.date) {
    const date = time.date + 'T00:00:00+08:00';
    instant(date);
    return date;
  }
  if (!time?.timestamp || !/^\d+$/.test(time.timestamp)) throw new Error('Invalid event time');
  return nowInDefaultZone(Number(time.timestamp) * 1000);
}

async function pages<T>(fetchPage: (page_token?: string) => Promise<{items?: T[]; page_token?: string; has_more?: boolean}>) {
  const items: T[] = [];
  const seen = new Set<string>();
  let token: string | undefined;
  for (;;) {
    const page = await fetchPage(token);
    if (!Array.isArray(page.items)) throw new Error('Missing calendar data');
    items.push(...page.items);
    if (!page.has_more) return items;
    token = page.page_token;
    if (!token || seen.has(token)) throw new Error('Incomplete calendar data');
    seen.add(token);
  }
}

export async function openPlanningCalendar(client: Client, owner: string, calendarId: string): Promise<PlanningCalendar> {
  const path = {calendar_id: calendarId};
  const {calendar, calendarEvent, freebusy} = client.calendar;
  const info = dataOf(await calendar.get({path}));
  if (info.calendar_id !== calendarId || info.type !== 'shared' || info.is_deleted ||
      (info.role !== 'writer' && info.role !== 'owner')) {
    throw new Error('Expected an authorized, writable shared calendar');
  }
  return {
    studyCalendarId: calendarId,
    async listPrimaryBusy({startIso, endIso}) {
      const data = dataOf(await freebusy.list({
        params: {user_id_type: 'open_id'},
        data: {user_id: owner, time_min: startIso, time_max: endIso, only_busy: true},
      }));
      // A successful freebusy response for an entirely free window is exactly data: {}.
      if (typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 0) return [];
      if (!Array.isArray(data.freebusy_list)) throw new Error('Missing primary calendar availability');
      return data.freebusy_list.map(({start_time: start, end_time: end}) => {
        range(start, end);
        return {start, end};
      });
    },
    async listStudyEvents({startIso, endIso}) {
      const [from, until] = range(startIso, endIso);
      const window = {start_time: seconds(startIso), end_time: seconds(endIso)};
      const events = await pages(async page_token =>
        dataOf(await calendarEvent.list({path, params: {...window, page_token}})));
      const result = new Map<string, CalendarEvent>();
      for (const entry of events) {
        if (entry.status === 'cancelled') continue;
        const instances = entry.recurrence ? await pages(async page_token => dataOf(await calendarEvent.instances({
          path: {...path, event_id: entry.event_id}, params: {...window, page_token},
        }))) : [entry];
        for (const e of instances) {
          if (e.status === 'cancelled') continue;
          const start = eventTime(e.start_time), end = eventTime(e.end_time);
          const [a, b] = range(start, end);
          if (b <= from || a >= until) continue;
          if (!e.event_id) throw new Error('Invalid event identifier');
          result.set(e.event_id, {id: e.event_id, calendarId, start, end, timeZone: DEFAULT_TIME_ZONE,
            title: e.summary ?? '', description: e.description});
        }
      }
      return [...result.values()];
    },
    async createStudyEvent(input) {
      const time = (iso: string) => ({timestamp: seconds(iso), timezone: 'Asia/Shanghai'});
      const response = await calendarEvent.create({
        path, params: {idempotency_key: input.idempotencyKey},
        data: {summary: input.title, description: input.description, need_notification: false,
          start_time: time(input.start), end_time: time(input.end), vchat: {vc_type: 'no_meeting'}},
      }).catch((error: unknown) => {
        // Only the explicit missing-scope response proves that this POST was denied.
        const response = (error as {response?: {status?: number; data?: {code?: number}}})?.response;
        if (response?.status === 400 && response.data?.code === 99991672) return {code: 99991672};
        throw error;
      });
      if (response.code === 99991672) return {rejected: true};
      const {event} = dataOf(response);
      if (!event?.event_id) throw new Error('Missing creation receipt');
      return {id: event.event_id};
    },
  };
}

// Buttons keep the original value shape, so cards already in the chat stay actionable.
function proposalCard(plan: Plan, reason: string) {
  const {id, version, preferences: p} = plan;
  const times = (s: string) => s.slice(0, 16).replace('T', ' ');
  const body = [
    reason, '截止 ' + times(plan.deadline) + '（UTC+8）',
    ...plan.slots.map((s, i) => (i + 1) + '. ' + times(s.start) + '–' + s.end.slice(11, 16) + ' ' + s.title + ' → ' + s.output),
    '勿扰 ' + p.quietHours.start + '–' + p.quietHours.end + '，每日上限 ' + p.dailyCapMinutes + ' 分钟，缓冲 ' + p.bufferMinutes + ' 分钟。',
    plan.goal.soft.length ? '偏好 · ' + plan.goal.soft.join('、') : '',
    '仅创建以上日程。回复「确认 ' + id + '」或「拒绝 ' + id + '」，也可直接说明修改意见。',
  ].filter(Boolean).join('\n');
  return {
    header: {title: {tag: 'plain_text', content: '待确认 · ' + plan.goal.goal}},
    elements: [
      {tag: 'div', text: {tag: 'lark_md', content: body}},
      {tag: 'action', actions: (['confirm', 'reject'] as const).map(actionType => ({
        tag: 'button', text: {tag: 'plain_text', content: actionType === 'confirm' ? '确认安排' : '拒绝'},
        value: {actionType, taskId: id, stateVersion: version},
      }))},
    ],
  };
}

/** Renders each planning reply for Feishu and sends it only to the bound owner. */
export function feishuReplies(client: Client, owner: string) {
  return async (reply: PlanningReply) => {
    const [kind, content] = reply.kind === 'text'
      ? ['text', {text: reply.text}] as const
      : ['interactive', proposalCard(reply.plan, reply.reason)] as const;
    const result = dataOf(await client.im.message.create({
      params: {receive_id_type: 'open_id'},
      data: {receive_id: owner, msg_type: kind, content: JSON.stringify(content), uuid: randomUUID()},
    }));
    if (!result.message_id) throw new Error('Missing message receipt');
    return {messageId: result.message_id};
  };
}

const click = z.object({
  event_id: z.string().min(1),
  operator: z.object({open_id: z.string().min(1)}),
  action: z.object({value: z.object({
    actionType: z.enum(['confirm', 'reject']), taskId: z.string().regex(/^[a-f0-9]{12}$/), stateVersion: z.int().positive(),
  })}),
});

// Return a transport ACK immediately. Only the application can report calendar success.
export function inboundHandlers(owner: string, enqueue: (input: PlanningInput) => void) {
  return {
    'im.message.receive_v1'(raw: {sender: {sender_id?: {open_id?: string}; sender_type: string};
      message: {message_type: string; chat_type: string; message_id: string; content: string}}) {
      const {message, sender} = raw;
      if (sender.sender_type !== 'user' || sender.sender_id?.open_id !== owner ||
          message.chat_type !== 'p2p' || message.message_type !== 'text' || !message.message_id) return;
      let body;
      try { body = JSON.parse(message.content); } catch { return; }
      if (typeof body?.text !== 'string') return;
      enqueue({kind: 'text', text: body.text, senderId: owner, eventId: 'message:' + message.message_id});
    },
    'card.action.trigger'(raw: unknown) {
      const parsed = click.safeParse(raw);
      if (!parsed.success || parsed.data.operator.open_id !== owner) return {};
      const {actionType: action, taskId: proposalId, stateVersion: version} = parsed.data.action.value;
      enqueue({kind: 'decision', decision: {action, proposalId, version}, senderId: owner,
        eventId: 'card:' + parsed.data.event_id});
      return {toast: {type: 'info', content: '已收到操作，结果请看私聊消息。'}};
    },
  };
}

export function feishuClient({appId, appSecret}: FeishuOptions, localTestPort?: number) {
  const httpInstance = defaultHttpInstance.create({timeout: 15000, maxRedirects: 0});
  httpInstance.interceptors.response.use(response => response.data);
  // Like the SDK's own interceptor, unwrap the HTTP envelope before returning to the SDK.
  // Axios types retain the original response type even after installing the interceptor.
  return new Client({appId, appSecret, logger,
    domain: localTestPort ? 'http://127.0.0.1:' + localTestPort : undefined,
    httpInstance: httpInstance as ConstructorParameters<typeof Client>[0]['httpInstance']});
}

export async function listenFeishu(config: FeishuOptions, enqueue: (input: PlanningInput) => void,
  signal: AbortSignal, ready: () => void) {
  const dispatcher = new EventDispatcher({logger}).register(inboundHandlers(config.owner, enqueue));
  let finish!: () => void;
  let fail!: () => void;
  const stopped = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = () => reject(new Error('Feishu connection failed'));
  });
  const ws = new WSClient({appId: config.appId, appSecret: config.appSecret, logger,
    handshakeTimeoutMs: 15000, onReady: ready, onError: fail});
  if (signal.aborted) return;
  signal.addEventListener('abort', finish, {once: true});
  try {
    void ws.start({eventDispatcher: dispatcher}).catch(fail);
    await stopped;
  } finally {
    signal.removeEventListener('abort', finish);
    ws.close({force: true});
  }
}
