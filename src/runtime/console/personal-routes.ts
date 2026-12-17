import type {FastifyInstance} from 'fastify';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {instant, nowInDefaultZone, range} from '../../core/calendar-time.ts';
import {ConsoleError, type ConsoleSession} from './sessions.ts';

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

const eventId = z.string().min(1).max(100);
const label = z.string().trim().min(1).max(100);
const ref = {id:eventId, version:z.int().positive(), requestId:eventId};
export function installPersonalRoutes(app:FastifyInstance, path:string, get:(params:unknown)=>ConsoleSession) {
  app.get(path+'/updates', async req => get(req.params).updates());
  app.patch(path+'/review', async req => {
    const s = get(req.params);
    const {time} = z.strictObject({time:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable()}).parse(req.body);
    return s.serial(async () => { await s.reviewTime(time); return s.snapshot(); });
  });
  app.post(path+'/adjustments', async req=>{
    const s=get(req.params);
    const data=z.strictObject({id:z.uuid(),eventId,action:z.enum(['confirm','reject','verify'])}).parse(req.body);
    return s.serial(()=>{ s.decide(data.id,data.eventId,data.action); return s.snapshot(); });
  });
  app.post(path+'/overlap',async req => {
    const s = get(req.params);
    const {runId,choice} = z.strictObject({runId:z.uuid(),choice:z.enum(['keep','adjust'])}).parse(req.body);
    return s.serial(() => { s.resolveOverlap(runId,choice); return s.snapshot(); });
  });
  app.post(path+'/tasks',async req => {
    const s = get(req.params);
    const minutes = z.int().nonnegative().nullable().optional();
    const input = z.strictObject({
      id:eventId.optional(), version:ref.version.optional(), requestId:eventId,
      title:label, goal:label.nullable().optional(), actualMinutes:minutes, remainingMinutes:minutes,
      progress:z.enum(['unknown','not-started','partial','done']).optional(),
    }).parse(req.body);
    return s.serial(()=>{ s.saveTask(input); return s.snapshot(); });
  });
  app.get(path+'/calendar/events/:event/history', async req => {
    const s = get(req.params);
    const {event} = z.object({event:eventId}).parse(req.params);
    return s.serial(() => s.history(event));
  });
  app.post(path + '/calendar/events', async req => {
    const s = get(req.params);
    const data = z.union([
      z.strictObject({...ref, action:z.enum(['delete','restore'])}),
      // Old Console clients sent a create-only body without action or revision.
      z.strictObject({title:label,start:z.string(),end:z.string()})
        .transform(data=>({...data,action:'save' as const,requestId:randomUUID()})),
      z.strictObject({action:z.literal('save').default('save'), requestId:eventId,
        id:eventId.optional(),version:ref.version.optional(),title:label.optional(),start:z.string().optional(),end:z.string().optional(),
        locked:z.boolean().optional(),parallel:z.boolean().optional(),taskId:eventId.nullable().optional(),newTask:label.optional()}),
    ]).parse(req.body);
    if (data.action==='save' && (data.start !== undefined || data.end !== undefined)) {
      [data.start,data.end] = parseInterval(data.start ?? '',data.end ?? '');
    }
    return s.serial(() => { s.edit(data); return s.snapshot(); });
  });
  app.post(path+'/calendar/move', async req => {
    const s = get(req.params);
    const minute = z.int().min(0).max(1439);
    const input = z.union([
      z.strictObject({...ref,day:z.iso.date(),startMinute:minute}),
      z.strictObject({...ref,endMinute:minute}),
    ]).parse(req.body);
    return s.serial(() => {
      // Recompute retries from the same base revision, never from an already moved event.
      const base = s.history(input.id).find(item=>item.version===input.version);
      if (!base) throw new ConsoleError('找不到原日程');
      const at = (date:string,m:number) => instant(date+'T00:00:00+08:00')+m*60_000;
      const from = 'day' in input ? at(input.day,input.startMinute) : instant(base.start);
      const to = 'endMinute' in input ? at(base.start.slice(0,10),input.endMinute) : from+(instant(base.end)-instant(base.start));
      const [start,end] = parseInterval(nowInDefaultZone(from),nowInDefaultZone(to));
      const {id,version,requestId} = input;
      s.edit({action:'save',id,version,requestId,start,end});
      return s.snapshot();
    });
  });
}
