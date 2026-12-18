import {addDays, instant, nowInDefaultZone} from './calendar-time.ts';
import {compatibleParallel, fitsAdjustment, type AdjustmentConstraint} from './adjustment-rules.ts';
import type {ChangeItem, LocalEvent, LocalTask, ParallelFit} from './console-contracts.ts';
import type {HardPreferences} from './schemas.ts';

export type Situation = {
  now: number; events: LocalEvent[]; tasks: LocalTask[]; prefs: HardPreferences;
  constraints: Map<string,AdjustmentConstraint>;
};
export type Suggestion = {reason: string; items: ChangeItem[]} | string;
/** Extend an event by minutes or until a clock time, or move it to a day offset and start time. IDs are resolved. */
export type ShiftRequest = {event?: string; minutes?: number; until?: string; day?: number; time?: string};
export type ParallelRequest = {host: string; task?: string; activity?: string; fit: ParallelFit; minutes?: number};
const minute = 60_000;
const iso = nowInDefaultZone;
const at = (day:string, time:string) => instant(day+'T'+time+':00+08:00');
const date = (ms:number) => iso(ms).slice(0,10);
const blocked = '在当前时段、任务上限和缓冲要求下排不下。可调整时间或改到另一天，原日程保持不变。';

// Without a plan's effort, keep the class the event's current start implies: deep inside a deep-work window.
function movable(ctx:Situation, e:LocalEvent):ChangeItem {
  const task = ctx.tasks.find(t=>t.id===e.taskId);
  const clock = iso(instant(e.start)).slice(11,16);
  const deep = ctx.prefs.deepWorkWindows.some(w=>w.start<w.end ? clock>=w.start && clock<w.end : clock>=w.start || clock<w.end);
  return {
    id:e.id, version:e.version, taskId:e.taskId, taskVersion:task?.version,
    title:e.title, fromStart:e.start, fromEnd:e.end, start:e.start, end:e.end,
    effort:(task && ctx.constraints.get(task.id)?.effort) ?? (deep ? 'deep' : 'light'),
  };
}

function allowed(ctx:Situation, item:ChangeItem, rest:LocalEvent[], items?:ChangeItem[]) {
  const goal=item.taskId ? ctx.constraints.get(item.taskId) : undefined;
  const task=ctx.tasks.find(t=>t.id===item.taskId);
  if (item.id && ctx.events.find(e=>e.id===item.id)?.locked) return false;
  return fitsAdjustment(item,rest,ctx.now,ctx.prefs,{goal,task,items});
}

// Validate the final group together. A moved slot may still overlap a neighbour's old time.
function checked(ctx:Situation, items:ChangeItem[], reason:string): Suggestion {
  const others = ctx.events.filter(e=>!items.some(i=>i.id===e.id));
  const projected = items.map((item,i):LocalEvent=>({
    id:item.id??'preview-'+i, start:item.start, end:item.end, title:item.title,
    taskId:item.id ? item.taskId : item.taskId??'preview-'+i, calendarId:'local', timeZone:ctx.prefs.timeZone, source:'agent',
    locked:false, parallel:false, version:1, deleted:false, updatedAt:iso(ctx.now),
  }));
  for (const [i,item] of items.entries()) {
    const rest = others.concat(projected.filter((_,j)=>j!==i));
    if (!allowed(ctx,item,rest,items)) return blocked;
  }
  return {reason,items};
}

function firstFit(ctx:Situation,item:ChangeItem,earliest:number,latest:number,length:number,others:LocalEvent[]) {
  const goal=item.taskId ? ctx.constraints.get(item.taskId) : undefined;
  const limits=goal ? [ctx.prefs,goal.preferences] : [ctx.prefs];
  if (limits.some(p=>length<p.slotMinMinutes*minute || length>p.slotMaxMinutes*minute)) return;
  const start=Math.max(ctx.now,earliest);
  const last=(goal ? Math.min(latest,instant(goal.deadline)) : latest)-length;
  if (start>last) return;
  // A free interval begins at the search boundary, when a window opens, or
  // when a quiet period or buffered event ends. Keep minute precision.
  const buffer=Math.max(...limits.map(p=>p.bufferMinutes))*minute;
  const openings=limits.flatMap(p=>[p.quietHours.end,...p.deepWorkWindows.map(w=>w.start),
    ...(item.effort==='light' ? p.lightWindows.map(w=>w.start) : [])]);
  const free=others.filter(e=>!e.deleted).map(e=>instant(e.end)+buffer);
  for (let day=date(start);day<=date(last);day=addDays(day,1)) {
    const midnight=at(day,'00:00');
    const candidates=new Set([midnight,start,...openings.map(clock=>at(day,clock)),...free]);
    for (const t of [...candidates].sort((a,b)=>a-b)) {
      if (t<start || t>last || date(t)!==day) continue;
      const from=Math.ceil(t/minute)*minute;
      if (from>last) continue;
      const next={...item,start:iso(from),end:iso(from+length)};
      if (allowed(ctx,next,others)) return next;
    }
  }
}

export function shiftDay(ctx:Situation,request:ShiftRequest,boundEventId?:string): Suggestion {
  const today=date(ctx.now);
  const direct = request.time !== undefined && request.minutes === undefined && request.until === undefined;
  if (!direct && (request.minutes === undefined) === (request.until === undefined)) {
    return '请说明新的结束时间（如“联调延长到 15:45”），或说“整体顺延 30 分钟”从原定结束时间起算。';
  }
  const ordered=ctx.events.filter(e=>!e.deleted && (direct ? instant(e.start)>ctx.now : date(instant(e.start))===today))
    .sort((a,b)=>instant(a.start)-instant(b.start));
  const target = (e:LocalEvent) => request.until !== undefined ? at(today,request.until) :
    instant(e.end)+Number(request.minutes)*minute;
  // An unnamed extension applies to the event the last question asked about, or to the one running now.
  const candidates = request.event ? ordered.filter(e=>e.id===request.event) : direct ? [] :
    boundEventId ? ordered.filter(e=>e.id===boundEventId) :
    ordered.filter(e=>e.taskId && instant(e.start)<=ctx.now && target(e)>ctx.now &&
      !ctx.tasks.some(t=>t.id===e.taskId && t.progress==='done'));
  const current=candidates.length===1 ? candidates[0] : undefined;
  if (!current) return '请指定要调整的日程名称和时间。';
  if (current.locked) return '「'+current.title+'」已锁定。请先手动解锁，或保留原安排。';
  const from=instant(current.start), end=instant(current.end);
  const first=movable(ctx,current);
  if (direct) {
    const day=request.day !== undefined ? addDays(today,request.day) : date(from);
    const start=at(day,request.time!);
    return checked(ctx,[{...first,start:iso(start),end:iso(start+end-from)}],'按指定时间改期，保留时长和原事件。');
  }
  const newEnd=target(current);
  if (newEnd<=end || newEnd<=ctx.now || newEnd-end>1440*minute || !Number.isFinite(newEnd)) return '请提供晚于原定结束时间和当前时间的新时刻。';
  const changes: ChangeItem[]=[{...first,end:iso(newEnd),extend:true}];
  let edge=newEnd;
  for (const next of ordered.slice(ordered.indexOf(current)+1)) {
    const start=instant(next.start);
    const buffer=Math.max(ctx.prefs.bufferMinutes,
      ctx.constraints.get(changes.at(-1)!.taskId??'')?.preferences.bufferMinutes??0,
      ctx.constraints.get(next.taskId??'')?.preferences.bufferMinutes??0)*minute;
    if (start>=edge+buffer) break;
    if (next.locked || instant(next.end)<=ctx.now) return '「'+next.title+'」已锁定或已经结束，不能直接顺延。请另选时间。';
    const shifted=Math.max(start+newEnd-end,edge+buffer);
    edge=shifted+instant(next.end)-start;
    changes.push({...movable(ctx,next),start:iso(shifted),end:iso(edge)});
  }
  return checked(ctx,changes,'从原定结束时间起延长「'+current.title+'」'+(newEnd-end)/minute+' 分钟，保留任务之间的缓冲。');
}

export function handleOverlap(ctx:Situation,id:string):Suggestion {
  const source=ctx.events.find(e=>e.id===id && !e.deleted);
  if (!source) return '原日程已变化，请查看最新日历。';
  const affected=ctx.events.filter(e=>!e.deleted && e.id!==id && instant(e.start)<instant(source.end) && instant(e.end)>instant(source.start));
  if (!affected.length) return '这组日程已不再重叠。';
  const canMove=(e:LocalEvent)=>!e.locked && instant(e.start)>ctx.now &&
    !ctx.tasks.some(t=>t.id===e.taskId && t.progress==='done');
  const moving=affected.filter(canMove);
  if (!moving.length && canMove(source)) moving.push(source);
  if (!moving.length) return '重叠日程已锁定或已经开始。请先核对进度与锁定状态，或保留现状。';
  const rest=ctx.events.filter(e=>!moving.includes(e));
  const items:ChangeItem[]=[];
  for (const e of moving.sort((a,b)=>instant(a.start)-instant(b.start))) {
    const start=instant(e.start), day=date(start);
    const midnight=at(addDays(day,1),'00:00');
    const find=(from:number,until:number)=>firstFit(ctx,movable(ctx,e),from,until,instant(e.end)-start,rest);
    const change=find(start,midnight) ?? find(at(day,'00:00'),midnight) ?? find(midnight,at(addDays(day,2),'00:00'));
    if (!change) return blocked;
    rest.push({...e,start:change.start,end:change.end});
    items.push(change);
  }
  const note=moving.length<affected.length && !moving.includes(source) ? '其他已锁定或已开始的重叠日程保持不变。' : '';
  return checked(ctx,items,'避开「'+source.title+'」附近的重叠时段，保留原时长。'+note);
}

export function parallel(ctx:Situation,request:ParallelRequest):Suggestion {
  const host=ctx.events.find(e=>e.id===request.host && !e.deleted && e.parallel && instant(e.end)>ctx.now);
  if (!host) return '请指定一条已开启“允许并行”的日程。若有多段行程，请提供完整名称。';
  const task=request.task === undefined ? undefined : ctx.tasks.find(t=>t.id===request.task);
  if (request.task !== undefined && (!task || task.id===host.taskId || !task.pending || task.progress==='done')) {
    return '请指定一项待排期的学习任务。';
  }
  const title=task?.title ?? request.activity;
  const goal=task && ctx.constraints.get(task.id);
  const effort=goal?.effort ?? 'light';
  if (!title) return '请说明要在途中进行的活动。';
  if (!compatibleParallel(request.fit,effort)) return '这两项活动不适合同时进行，原日程保持不变。';
  const minutes=request.minutes ?? task?.remainingMinutes;
  if (!minutes) return '请说明并行活动需要多少分钟。';
  const item=firstFit(ctx,{title,start:'',end:'',taskId:task?.id,taskVersion:task?.version,
    effort,parallelWith:host.id,fit:request.fit}, instant(host.start),instant(host.end),minutes*minute,ctx.events);
  return item ? {items:[item],reason:'「'+host.title+'」允许并行，可以在途中'+title+'，保持行程时间不变。'} : blocked;
}

/** Schedule remaining work on the given business day, never before now. */
export function continueTomorrow(ctx:Situation,tasks:LocalTask[],day:string):Suggestion {
  const items: ChangeItem[]=[];
  const rest=[...ctx.events];
  for (const task of tasks) {
    if (task.progress==='done' || !task.remainingMinutes ||
        ctx.events.some(e=>!e.deleted && e.taskId===task.id && instant(e.start)>ctx.now)) continue;
    const title=task.remainingWork ? task.title+' · '+task.remainingWork : task.title;
    const goal=ctx.constraints.get(task.id);
    const bounds=goal?.preferences??ctx.prefs;
    const count=Math.ceil(task.remainingMinutes/Math.min(bounds.slotMaxMinutes,ctx.prefs.slotMaxMinutes));
    const base=Math.floor(task.remainingMinutes/count);
    const fail='「'+task.title+'」明天无法在期限与作息限制内排下，请调整时长或期限。日历未变。';
    if (base<Math.max(bounds.slotMinMinutes,ctx.prefs.slotMinMinutes) ||
        task.remainingMinutes>Math.min(bounds.dailyCapMinutes,ctx.prefs.dailyCapMinutes)) return fail;
    for (let i=0;i<count;i++) {
      const minutes=base+Number(i<task.remainingMinutes%count);
      const item=firstFit(ctx,{title,start:'',end:'',taskId:task.id,taskVersion:task.version,
        effort:goal?.effort??'deep'},at(day,'00:00'),at(addDays(day,1),'00:00'),minutes*minute,rest);
      if (!item) return fail;
      items.push(item);
      rest.push({id:'preview-'+items.length,calendarId:'local',timeZone:ctx.prefs.timeZone,source:'agent',
        title:item.title,start:item.start,end:item.end,taskId:task.id,parallel:false,locked:false,
        version:1,deleted:false,updatedAt:iso(ctx.now)});
    }
  }
  return items.length ? checked(ctx,items,'按你确认的剩余工作量安排明天，保留原有日程。') : '暂无需要新排的时段。';
}
