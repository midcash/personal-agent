import Fastify from 'fastify';
import {z, ZodError} from 'zod';
import {addDays, instant, nowInDefaultZone} from '../../core/calendar-time.ts';
import {randomUUID} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openDirectory, type Profile} from '../../adapters/console-store.ts';
import {CalendarError} from '../../adapters/console-calendar.ts';
import {acquireExclusiveHostLock} from '../host.ts';
import {installPersonalRoutes} from './personal-routes.ts';
import {Scenario, loadScenario, insertConflict, initialTime} from './scenarios.ts';
import {TimeWindowSchema} from '../../core/schemas.ts';
import {ConsoleError, openSession, type ConsoleSession, type Settings} from './sessions.ts';

const prefix = '/api/console';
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
  const {development} = settings;
  const base = settings.dataDir ?? mkdtempSync(join(tmpdir(), 'cm-console-'));
  const root = join(base, development ? 'development' : 'personal');
  let directory: ReturnType<typeof openDirectory>;
  let lock: ReturnType<typeof acquireExclusiveHostLock> | undefined;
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
    if (err instanceof CalendarError) return res.code(400).send({error:err.message});
    if (err instanceof ConsoleError) return res.code(err.status).send({error: err.message});
    if (err instanceof ZodError || (err instanceof Error && 'statusCode' in err && Number(err.statusCode) < 500)) {
      return res.code(400).send({error: '请求参数无效，请检查输入。'});
    }
    settings.log({operation: 'request_failed', type: 'internal', error: err instanceof Error ? err.message : String(err)});
    return res.code(500).send({error: '处理失败，请查看本地终端。'});
  });
  async function shutdown() {
    try {
      await Promise.all([...sessions.values()].map(s => s.close()));
    } finally {
      sessions.clear();
      directory?.close();
      lock?.close();
      lock = undefined;
      if (settings.dataDir === undefined) rmSync(base, {recursive:true,force:true});
    }
  }
  app.addHook('onClose', async () => { if (lock) await shutdown(); });
  app.addHook('onReady', async () => {
    if (!development && !real) throw new ConsoleError('正常模式需要配置 DeepSeek 密钥。可用 --dev 运行独立示例。',503);
    mkdirSync(root,{recursive:true});
    lock = acquireExclusiveHostLock(join(root,'console.lock.sqlite'));
    try {
      directory = openDirectory(root);
      const profiles = directory.profiles();
      if (!development && profiles.length > 1) throw new Error('个人目录包含多个会话，请核对数据目录。');
      for (const p of profiles) {
        z.uuid().parse(p.id);
        mode.parse(p.model);
        if (!development && (p.model === 'mock' || p.scenario)) throw new Error('个人目录包含测试数据。');
        if (!real && p.model !== 'mock') continue;
        sessions.set(p.id,await openSession(p,settings,join(root,p.id),directory.update));
      }
      if (!development && !profiles.length) await create('flash');
    } catch (error) {
      await shutdown();
      throw error;
    }
  });
  function requireDevelopment() {
    if (!development) throw new ConsoleError('仅开发测试模式可用',403);
  }
  function get(params: unknown) {
    const item = sessions.get(z.object({id: z.string()}).parse(params).id);
    if (!item) throw new ConsoleError('会话不存在或已重置', 404);
    return item;
  }
  app.get(prefix + '/models', async () => ({real, development}));
  app.get(prefix + '/scenarios', async () => development ? Scenario.options : []);
  async function create(model: z.infer<typeof mode>, scenario?: z.infer<typeof Scenario>, replacing?: string) {
    if (model !== 'mock' && scenario) throw new ConsoleError('预设场景仅使用 Mock');
    if (model !== 'mock' && !real) throw new ConsoleError('未配置 DeepSeek 密钥', 503);
    const profile: Profile = {id: randomUUID(), model, scenario, clock: scenario ? instant(initialTime) : Date.now(), updated:nowInDefaultZone()};
    const item = await openSession(profile, settings, join(root,profile.id), directory.update);
    try {
      if (scenario) await loadScenario(item,scenario);
      directory.publish(profile, replacing);
      sessions.set(item.id, item);
      return item;
    } catch (error) {await item.close(); throw error}
  }
  app.get(prefix + '/sessions', async () => [...sessions.values()].map(x => x.summary()).sort((a,b) => b.updated.localeCompare(a.updated)));
  app.post(prefix + '/sessions', async req => {
    requireDevelopment();
    const {model,scenario} = z.strictObject({model: mode.default('mock'), scenario:Scenario.optional()}).parse(req.body);
    const item = await create(model,scenario);
    return item.snapshot();
  });
  app.post(path+'/reset', async req => {
    requireDevelopment();
    const s = get(req.params);
    const fresh = await s.serial(async () => {
      const item = await create(s.summary().model,s.scenario,s.id);
      sessions.delete(s.id);
      return item;
    });
    await s.close();
    return fresh.snapshot();
  });
  app.patch(path+'/clock', async req => {
    requireDevelopment();
    const s = get(req.params);
    const {change} = z.strictObject({change:z.union([z.int().min(1).max(1440),z.string()])}).parse(req.body);
    return s.serial(async ()=>{ await s.setTime(change); return s.snapshot(); });
  });
  app.patch(path+'/preferences', async req => {
    const s = get(req.params);
    const {notes,...hard} = z.strictObject({
      quietHours: TimeWindowSchema, dailyCapMinutes:z.int(), bufferMinutes:z.int(),slotMaxMinutes:z.int().min(20).max(120).optional(),
      notes:z.array(z.string()),
    }).parse(req.body);
    return s.serial(()=>{ s.preferences(hard,notes); return s.snapshot(); });
  });
  app.post(path+'/faults', async req => {
    requireDevelopment();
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
    if (anchor < '1900' || anchor >= '2200') throw new ConsoleError('日期超出范围');
    const first = count === 7 ? (new Date(anchor).getUTCDay() + 6) % 7 : 0;
    return Array.from({length: count}, (_, i) => addDays(anchor, i + offset - first));
  });
  installPersonalRoutes(app, path, get);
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
  if (development && settings.diagnostics) {
    const base = '/diagnostics/sessions/:id';
    app.get(base+'/state', async req=>{
      const s = get(req.params);
      return s.serial(async ()=>{
        const {id,model,now,status,plans,preferences,fault,scenario} = await s.snapshot();
        return {id,model,now,status,plans,preferences,fault,scenario,runIds:s.runIds()};
      });
    });
    app.get(base+'/runs/:runId', async req=>{
      const s = get(req.params);
      const {runId} = z.object({runId:z.string()}).parse(req.params);
      return s.serial(()=>s.diagnosticRun(runId));
    });
    app.get(base+'/calendar', async req=>{
      const s = get(req.params);
      return s.serial(s.agenda);
    });
  }
  return app;
}
