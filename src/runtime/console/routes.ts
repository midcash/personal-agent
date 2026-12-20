import Fastify from 'fastify';
import {mkdtempSync, mkdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {z, ZodError} from 'zod';
import {openConsoleStore} from '../../adapters/console-store.ts';
import {CalendarDomainError, validateSameDayInterval} from '../../core/calendar.ts';
import {addDays, DEFAULT_TIME_ZONE} from '../../core/calendar-time.ts';
import type {ConsoleMode} from '../../core/console-contracts.ts';
import {TimeWindowSchema} from '../../core/schemas.ts';
import {acquireExclusiveHostLock} from '../host.ts';
import {Scenario, insertConflict, loadScenario} from './scenarios.ts';
import {ConsoleError, openSession, type ConsoleSession, type Settings} from './sessions.ts';

const prefix = '/api/console';
const path = prefix + '/sessions/:id';
const modeSchema = z.enum(['mock', 'flash', 'pro']);
const eventId = z.string().min(1).max(100);
const decision = z.strictObject({
  eventId,
  action: z.enum(['confirm', 'reject', 'verify', 'close']),
  proposalId: z.union([z.uuid(), z.string().regex(/^[a-f0-9]{12}$/)]),
  version: z.int().positive(),
});

function domainStatus(code: CalendarDomainError['code']): number {
  if (code === 'not_found') return 404;
  if (code === 'invalid_interval' || code === 'approval_required') return 400;
  return 409;
}

export function createConsole(settings: Settings) {
  const app = Fastify({bodyLimit: 32_768, logger: false});
  const consoleMode: ConsoleMode = settings.mode ?? 'dev';
  const ephemeral = !settings.dataDir;
  const dataDir = settings.dataDir ?? mkdtempSync(join(tmpdir(), 'cm-console-root-'));
  mkdirSync(dataDir, {recursive: true});

  const lockDb = acquireExclusiveHostLock(join(dataDir, 'console.lock.sqlite'));
  let consoleStore: ReturnType<typeof openConsoleStore>;
  try {
    consoleStore = openConsoleStore(join(dataDir, 'console.sqlite'));
  } catch (error) {
    lockDb.close();
    if (ephemeral) rmSync(dataDir, {recursive: true, force: true});
    throw error;
  }

  const sessions = new Map<string, ConsoleSession>();
  const real = !!settings.env.DEEPSEEK_API_KEY?.trim();
  let initPromise: Promise<void> | undefined;

  async function ensureLoaded() {
    if (!initPromise) {
      initPromise = (async () => {
        const persisted = consoleStore.listSessions();
        for (const meta of persisted) {
          if (consoleMode === 'personal' && sessions.size > 0) break;
          try {
            const restored = await openSession({
              id: meta.id,
              mode: consoleMode,
              model: meta.model,
              dataDir,
              consoleStore,
              settings,
              scenario: meta.scenario ? Scenario.parse(meta.scenario) : undefined,
              clockMs: meta.clockMs,
              updatedAt: meta.updatedAt,
            });
            sessions.set(restored.id, restored);
          } catch (error) {
            settings.log({
              operation: 'session_restore_failed',
              sessionId: meta.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (consoleMode === 'personal' && sessions.size === 0) {
          const initial = await openSession({
            mode: 'personal',
            model: real ? 'flash' : 'mock',
            dataDir,
            consoleStore,
            settings,
          });
          sessions.set(initial.id, initial);
        }
      })().catch(error => {
        initPromise = undefined;
        throw error;
      });
    }
    await initPromise;
  }

  function requireDev() {
    if (consoleMode !== 'dev') throw new ConsoleError('仅开发模式支持此操作', 403);
  }

  app.addHook('onRequest', async (req, res) => {
    const {host, origin} = req.headers;
    if (
      !host ||
      !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) ||
      (origin && origin !== 'http://' + host) ||
      req.headers['sec-fetch-site'] === 'cross-site'
    ) {
      throw new ConsoleError('只允许本机同源访问', 403);
    }
    res
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header(
        'Content-Security-Policy',
        "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'",
      );
    if (!['GET', 'HEAD'].includes(req.method) && !req.headers['content-type']?.startsWith('application/json')) {
      throw new ConsoleError('需要 JSON 请求', 415);
    }
    if (req.url.startsWith(prefix) || req.url.startsWith('/diagnostics')) {
      await ensureLoaded();
    }
  });

  app.setErrorHandler((err, _req, res) => {
    if (err instanceof ConsoleError) return res.code(err.status).send({error: err.message});
    if (err instanceof CalendarDomainError) return res.code(domainStatus(err.code)).send({error: err.message});
    if (err instanceof ZodError || (err instanceof Error && 'statusCode' in err && Number(err.statusCode) < 500)) {
      return res.code(400).send({error: '请求参数无效，请检查输入。'});
    }
    settings.log({
      operation: 'request_failed',
      type: 'internal',
      error: err instanceof Error ? err.message : String(err),
    });
    return res.code(500).send({error: '处理失败，请查看本地终端。'});
  });

  app.addHook('onClose', async () => {
    try {
      if (initPromise) await initPromise.catch(() => {});
      await Promise.all([...sessions.values()].map(s => s.close({removeFiles: ephemeral})));
    } finally {
      consoleStore.close();
      lockDb.close();
      if (ephemeral) rmSync(dataDir, {recursive: true, force: true});
    }
  });

  function get(params: unknown) {
    const item = sessions.get(z.object({id: z.string()}).parse(params).id);
    if (!item) throw new ConsoleError('会话不存在或已重置', 404);
    return item;
  }

  app.get(prefix + '/models', async () => ({real, mode: consoleMode}));
  app.get(prefix + '/scenarios', async () => (consoleMode === 'dev' ? Scenario.options : []));

  async function create(model: z.infer<typeof modeSchema>, scenario?: z.infer<typeof Scenario>) {
    if (consoleMode === 'personal') {
      if (scenario) throw new ConsoleError('个人模式不支持预设场景', 403);
      if (sessions.size > 0) throw new ConsoleError('个人模式仅保留唯一长期会话', 403);
    }
    if (model !== 'mock' && scenario) throw new ConsoleError('预设场景仅使用 Mock');
    if (model !== 'mock' && !real) throw new ConsoleError('未配置 DeepSeek 密钥', 503);
    const item = await openSession({mode: consoleMode, model, dataDir, consoleStore, settings, scenario});
    try {
      if (scenario) await loadScenario(item, scenario);
      sessions.set(item.id, item);
      return item;
    } catch (error) {
      consoleStore.deleteSession(item.id);
      await item.close({removeFiles: true});
      throw error;
    }
  }

  app.get(prefix + '/sessions', async () =>
    [...sessions.values()].map(x => x.summary()).sort((a, b) => b.updated.localeCompare(a.updated)),
  );
  app.post(prefix + '/sessions', async req => {
    const {model, scenario} = z
      .strictObject({model: modeSchema.default('mock'), scenario: Scenario.optional()})
      .parse(req.body);
    const item = await create(model, scenario);
    return item.snapshot();
  });

  app.post(path + '/reset', async req => {
    requireDev();
    const s = get(req.params);
    const fresh = await s.serial(async () => {
      const item = await create(s.summary().model, s.scenario);
      sessions.delete(s.id);
      consoleStore.deleteSession(s.id);
      return item;
    });
    await s.close({removeFiles: true});
    return fresh.snapshot();
  });

  app.patch(path + '/clock', async req => {
    requireDev();
    const s = get(req.params);
    const {change} = z.strictObject({change: z.union([z.int().min(1).max(1440), z.string()])}).parse(req.body);
    return s.serial(() => {
      s.setTime(change);
      return s.snapshot();
    });
  });

  app.patch(path + '/preferences', async req => {
    const s = get(req.params);
    const {notes, ...hard} = z
      .strictObject({
        quietHours: TimeWindowSchema.optional(),
        dailyCapMinutes: z.int().optional(),
        bufferMinutes: z.int().optional(),
        notes: z.array(z.string()),
      })
      .parse(req.body);
    return s.serial(() => {
      s.preferences(hard, notes);
      return s.snapshot();
    });
  });

  app.post(path + '/faults', async req => {
    requireDev();
    const s = get(req.params);
    const {kind} = z
      .strictObject({kind: z.enum(['repeat', 'duplicate', 'old', 'conflict', 'reject', 'lost', 'lost-read', 'none'])})
      .parse(req.body);
    return s.serial(async () => {
      if (kind === 'repeat' || kind === 'old' || kind === 'duplicate') {
        const run = await s.replay(kind);
        return {...s.snapshot(), runId: run.runId};
      }
      if (kind === 'conflict') {
        if (!insertConflict(s)) throw new ConsoleError('请先生成一份待确认提案');
      } else s.arm(kind);
      return s.snapshot();
    });
  });

  app.get(path, async req => {
    const s = get(req.params);
    return s.serial(() => s.snapshot());
  });
  app.get(path + '/calendar', async req => {
    const s = get(req.params);
    return s.serial(() => s.agenda());
  });

  app.get(prefix + '/days', async req => {
    const {anchor, count, offset} = z
      .object({
        anchor: z.iso.date(),
        count: z.coerce.number().pipe(z.union([z.literal(3), z.literal(7)])),
        offset: z.coerce.number().int().min(-7).max(7),
      })
      .parse(req.query);
    if (anchor < '1900' || anchor >= '2200') throw new ConsoleError('日期超出范围');
    const first = count === 7 ? (new Date(anchor).getUTCDay() + 6) % 7 : 0;
    return Array.from({length: count}, (_, i) => addDays(anchor, i + offset - first));
  });

  app.post(path + '/calendar/events', async req => {
    const s = get(req.params);
    const data = z
      .strictObject({
        title: z.string().trim().min(1).max(120),
        start: z.string(),
        end: z.string(),
        description: z.string().max(1000).optional(),
        locked: z.boolean().optional(),
      })
      .parse(req.body);
    const [start, end] = validateSameDayInterval(data.start, data.end);
    return s.serial(() => {
      const {overlaps} = s.createEvent({
        title: data.title,
        start,
        end,
        timeZone: DEFAULT_TIME_ZONE,
        description: data.description,
        locked: data.locked,
      });
      return s.snapshot(overlaps);
    });
  });

  app.patch(path + '/calendar/events/:eventId', async req => {
    const s = get(req.params);
    const {eventId: targetId} = z.object({eventId}).parse(req.params);
    const data = z
      .strictObject({
        title: z.string().trim().min(1).max(120).optional(),
        start: z.string().optional(),
        end: z.string().optional(),
        description: z.string().max(1000).nullable().optional(),
        locked: z.boolean().optional(),
        expectedVersion: z.int().positive(),
      })
      .parse(req.body);
    return s.serial(() => {
      const existing = s.calendar.getEvent(targetId);
      if (!existing) throw new CalendarDomainError('not_found', '日程不存在');
      const [start, end] =
        data.start !== undefined || data.end !== undefined
          ? validateSameDayInterval(data.start ?? existing.start, data.end ?? existing.end)
          : [undefined, undefined];
      const {overlaps} = s.updateEvent(targetId, {
        title: data.title,
        start,
        end,
        description: data.description,
        locked: data.locked,
        expectedVersion: data.expectedVersion,
      });
      return s.snapshot(overlaps);
    });
  });

  app.delete(path + '/calendar/events/:eventId', async req => {
    const s = get(req.params);
    const {eventId: targetId} = z.object({eventId}).parse(req.params);
    const data = z
      .strictObject({
        expectedVersion: z.int().positive(),
      })
      .parse(req.body);
    return s.serial(() => {
      s.deleteEvent(targetId, data.expectedVersion);
      return s.snapshot();
    });
  });

  app.post(path + '/calendar/events/:eventId/restore', async req => {
    const s = get(req.params);
    const {eventId: targetId} = z.object({eventId}).parse(req.params);
    const data = z
      .strictObject({
        expectedVersion: z.int().positive(),
      })
      .parse(req.body);
    return s.serial(() => {
      const {overlaps} = s.restoreEvent(targetId, data.expectedVersion);
      return s.snapshot(overlaps);
    });
  });

  app.patch(path + '/model', async req => {
    const s = get(req.params);
    const {model} = z.strictObject({model: modeSchema}).parse(req.body);
    return s.serial(async () => {
      await s.switchModel(model);
      return s.snapshot();
    });
  });

  app.post(path + '/messages', async req => {
    const s = get(req.params);
    const {text, eventId: key} = z.strictObject({text: z.string().trim().min(1).max(2000), eventId}).parse(req.body);
    return s.serial(async () => {
      const run = await s.deliver(text, key);
      return {...s.snapshot(), runId: run.runId};
    });
  });

  app.post(path + '/actions', async req => {
    const s = get(req.params);
    const {eventId: key, ...action} = decision.parse(req.body);
    return s.serial(async () => {
      const run = await s.deliver(action, key);
      return {...s.snapshot(), runId: run.runId};
    });
  });

  if (settings.diagnostics) {
    const base = '/diagnostics/sessions/:id';
    app.get(base + '/state', async req => {
      const s = get(req.params);
      return s.serial(() => {
        const {id, model, now, status, plans, preferences, fault, scenario} = s.snapshot();
        return {id, model, now, status, plans, preferences, fault, scenario, runIds: s.runIds()};
      });
    });
    app.get(base + '/runs/:runId', async req => {
      const s = get(req.params);
      const {runId} = z.object({runId: z.string()}).parse(req.params);
      return s.serial(() => s.diagnosticRun(runId));
    });
    app.get(base + '/calendar', async req => {
      const s = get(req.params);
      return s.serial(() => s.agenda());
    });
  }
  return app;
}
