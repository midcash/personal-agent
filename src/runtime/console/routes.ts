import Fastify from 'fastify';
import {z, ZodError} from 'zod';
import {addDays, DEFAULT_TIME_ZONE, instant, nowInDefaultZone, range} from '../../core/calendar-time.ts';
import {randomUUID} from 'node:crypto';
import {Scenario, loadScenario, insertConflict} from './scenarios.ts';
import {TimeWindowSchema} from '../../core/schemas.ts';
import {ConsoleError, openSession, type ConsoleSession, type Settings} from './sessions.ts';

const prefix = '/api/console';
function parseInterval(start: string, end: string) {
  try {
    range(start, end);
    const pair = [start, end].map(t => nowInDefaultZone(instant(t)));
    if (pair[0].slice(0,10) !== pair[1].slice(0,10) || pair[0] < '1900' || pair[1] >= '2200') throw new Error();
    return pair;
  } catch {
    throw new ConsoleError('请选择同一天的有效起止时间');
  }
}
const path = prefix + '/sessions/:id';
const mode = z.enum(['mock', 'flash', 'pro']);
const eventId = z.string().min(1).max(100);
const decision = z.strictObject({
  eventId, action: z.enum(['confirm', 'reject']), proposalId: z.string().regex(/^[a-f0-9]{12}$/),
  version: z.int().positive(),
});

export function createConsole(settings: Settings) {
  const app = Fastify({bodyLimit: 32_768, logger: false});
  const sessions = new Map<string, ConsoleSession>();
  const real = !!settings.env.DEEPSEEK_API_KEY?.trim();

  app.addHook('onRequest', async (req, res) => {
    const {host, origin} = req.headers;
    if (!host || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) ||
      (origin && origin !== 'http://' + host) || req.headers['sec-fetch-site'] === 'cross-site') {
      throw new ConsoleError('只允许本机同源访问', 403);
    }
    res.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'");
    if (!['GET', 'HEAD'].includes(req.method) && !req.headers['content-type']?.startsWith('application/json')) {
      throw new ConsoleError('需要 JSON 请求', 415);
    }
  });
  app.setErrorHandler((err, _req, res) => {
    if (err instanceof ConsoleError) return res.code(err.status).send({error: err.message});
    if (err instanceof ZodError || (err instanceof Error && 'statusCode' in err && Number(err.statusCode) < 500)) {
      return res.code(400).send({error: '请求参数无效，请检查输入。'});
    }
    settings.log({operation: 'request_failed', type: 'internal'});
    return res.code(500).send({error: '处理失败，请查看本地终端。'});
  });
  app.addHook('onClose', async () => { await Promise.all([...sessions.values()].map(s => s.close())); });
  function get(params: unknown) {
    const item = sessions.get(z.object({id: z.string()}).parse(params).id);
    if (!item) throw new ConsoleError('会话不存在或已重置', 404);
    return item;
  }
  app.get(prefix + '/models', async () => ({real}));
  app.get(prefix + '/scenarios', async () => Scenario.options);
  async function create(model: z.infer<typeof mode>, scenario?: z.infer<typeof Scenario>) {
    if (model !== 'mock' && scenario) throw new ConsoleError('预设场景仅使用 Mock');
    if (model !== 'mock' && !real) throw new ConsoleError('未配置 DeepSeek 密钥', 503);
    const item = await openSession(model, settings, scenario);
    try {
      if (scenario) await loadScenario(item,scenario);
      sessions.set(item.id, item);
      return item;
    } catch (error) {await item.close(); throw error}
  }
  app.get(prefix + '/sessions', async () => [...sessions.values()].map(x => x.summary()).sort((a,b) => b.updated.localeCompare(a.updated)));
  app.post(prefix + '/sessions', async req => {
    const {model,scenario} = z.strictObject({model: mode.default('mock'), scenario:Scenario.optional()}).parse(req.body);
    const item = await create(model,scenario);
    return item.snapshot();
  });
  app.post(path+'/reset', async req => {
    const s = get(req.params);
    const fresh = await s.serial(async () => {
      const item = await create(s.summary().model,s.scenario);
      sessions.delete(s.id);
      return item;
    });
    await s.close();
    return fresh.snapshot();
  });
  app.patch(path+'/clock', async req => {
    const s = get(req.params);
    const {change} = z.strictObject({change:z.union([z.int().min(1).max(1440),z.string()])}).parse(req.body);
    return s.serial(()=>{ s.setTime(change); return s.snapshot(); });
  });
  app.patch(path+'/preferences', async req => {
    const s = get(req.params);
    const {notes,...hard} = z.strictObject({
      quietHours: TimeWindowSchema, dailyCapMinutes:z.int(), bufferMinutes:z.int(),
      notes:z.array(z.string()),
    }).parse(req.body);
    return s.serial(()=>{ s.preferences(hard,notes); return s.snapshot(); });
  });
  app.post(path+'/faults', async req => {
    const s = get(req.params);
    const {kind} = z.strictObject({kind:z.enum(['repeat','duplicate','old','conflict','reject','lost','lost-read','none'])}).parse(req.body);
    return s.serial(async ()=>{
      if (kind==='repeat'||kind==='old'||kind==='duplicate') {
        const run = await s.replay(kind);
        return {...await s.snapshot(),runId:run.runId};
      }
      if (kind==='conflict') {
        if (!insertConflict(s)) throw new ConsoleError('请先生成一份待确认提案');
      } else s.arm(kind);
      return s.snapshot();
    });
  });
  app.get(path, async req => {
    const s = get(req.params);
    return s.serial(s.snapshot);
  });
  app.get(path + '/calendar', async req => {
    const s = get(req.params);
    return s.serial(s.agenda);
  });
  app.get(prefix + '/days', async req => {
    const {anchor, count, offset} = z.object({
      anchor: z.iso.date(), count: z.coerce.number().pipe(z.union([z.literal(3), z.literal(7)])),
      offset: z.coerce.number().int().min(-7).max(7),
    }).parse(req.query);
    const first = count === 7 ? (new Date(anchor).getUTCDay() + 6) % 7 : 0;
    return Array.from({length: count}, (_, i) => addDays(anchor, i + offset - first));
  });
  app.post(path + '/calendar/events', async req => {
    const s = get(req.params);
    const data = z.strictObject({
      title: z.string().trim().min(1).max(80), start: z.string(), end: z.string(),
    }).parse(req.body);
    const [start, end] = parseInterval(data.start, data.end);
    return s.serial(async () => {
      s.calendar.seedPrimaryEvent({id: randomUUID(), title: data.title, start, end, timeZone: DEFAULT_TIME_ZONE});
      return s.snapshot();
    });
  });
  app.patch(path + '/model', async req => {
    const s = get(req.params);
    const {model} = z.strictObject({model: mode}).parse(req.body);
    return s.serial(() => { s.switchModel(model); return s.snapshot(); });
  });
  app.post(path + '/messages', async req => {
    const s = get(req.params);
    const {text, eventId: key} = z.strictObject({text: z.string().trim().min(1).max(2000), eventId}).parse(req.body);
    return s.serial(async () => {
      const run = await s.deliver(text, key);
      return {...await s.snapshot(), runId: run.runId};
    });
  });
  app.post(path + '/actions', async req => {
    const s = get(req.params);
    const {eventId: key, ...action} = decision.parse(req.body);
    return s.serial(async () => {
      const run = await s.deliver(action, key);
      return {...await s.snapshot(), runId: run.runId};
    });
  });
  if (settings.diagnostics) {
    const base = '/diagnostics/sessions/:id';
    app.get(base+'/state', async req=>{
      const s = get(req.params);
      return s.serial(async ()=>{
        const {id,model,now,status,plans,preferences,fault,scenario} = await s.snapshot();
        return {id,model,now,status,plans,preferences,fault,scenario,runIds:[...s.runs.keys()]};
      });
    });
    app.get(base+'/runs/:runId', async req=>{
      const s = get(req.params);
      const {runId} = z.object({runId:z.string()}).parse(req.params);
      return s.serial(()=>{
        const result = s.runs.get(runId);
        if (!result) throw new ConsoleError('执行记录不存在',404);
        const {user:_user, text:_text, ...summary} = result.summary;
        return {sessionId:s.id,...summary,entries:result.entries};
      });
    });
    app.get(base+'/calendar', async req=>{
      const s = get(req.params);
      return s.serial(s.agenda);
    });
  }
  return app;
}
