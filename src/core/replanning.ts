import {addDays, instant, nowInDefaultZone} from './calendar-time.ts';
import {durationMinutes} from './planning-preferences.ts';
import {fitsAdjustment} from './adjustment-rules.ts';
import type {ChangeItem, LocalEvent, LocalTask} from './console-contracts.ts';
import type {HardPreferences} from './schemas.ts';

export type Situation = {
  now: number; events: LocalEvent[]; tasks: LocalTask[]; prefs: HardPreferences;
  constraints: Map<string,{deadline:string; effort:'light'|'deep'; preferences:HardPreferences}>;
};
export type Suggestion = {reason: string; items: ChangeItem[]} | string;
const minute = 60_000;
const iso = nowInDefaultZone;
const at = (day:string, time:string) => instant(day+'T'+time+':00+08:00');
const date = (ms:number) => iso(ms).slice(0,10);
const blocked = '在当前时段、任务上限和缓冲要求下排不下。可调整时间或改到另一天，原日程保持不变。';

function matches(title:string, text:string) {
  if (text.includes(title)) return true;
  return ['联调','脚本','讲稿','面试','演练','学习','阅读','动车','高铁','列车','散步','步行','火车','通勤'].some(word=>title.includes(word)&&text.includes(word));
}

function movable(ctx:Situation, e:LocalEvent):ChangeItem {
  const task = ctx.tasks.find(t=>t.id===e.taskId);
  const effort = task && ctx.constraints.get(task.id)?.effort;
  return {
    id:e.id, version:e.version, taskId:e.taskId, taskVersion:task?.version,
    title:e.title, fromStart:e.start, fromEnd:e.end, start:e.start, end:e.end,
    effort:effort || (/阅读|复习|整理/.test(e.title)?'light':'deep'),
  };
}

function allowed(ctx:Situation, item:ChangeItem, rest:LocalEvent[]) {
  const goal=item.taskId && ctx.constraints.get(item.taskId);
  if (goal && (instant(item.end)>instant(goal.deadline) || !fitsAdjustment(item,rest,ctx.now,goal.preferences))) return false;
  if (item.taskId && ctx.tasks.some(t=>t.id===item.taskId && t.progress==='done')) return false;
  if (item.id && ctx.events.find(e=>e.id===item.id)?.locked) return false;
  return fitsAdjustment(item,rest,ctx.now,ctx.prefs);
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
    if (!allowed(ctx,item,rest)) return blocked;
  }
  return {reason,items};
}

function firstFit(ctx:Situation,item:ChangeItem,earliest:number,latest:number,length:number,others:LocalEvent[]) {
  const step=5*minute;
  for (let t=Math.ceil(Math.max(ctx.now,earliest)/step)*step; t+length<=latest; t+=step) {
    const next={...item,start:iso(t),end:iso(t+length)};
    if (allowed(ctx,next,others)) return next;
  }
}

export function shiftDay(ctx:Situation,text:string): Suggestion {
  const today=date(ctx.now);
  const direct = /(?:移到|改到|挪到|改为|改期到)\s*(今天|明天|后天)?\s*([01]?\d|2[0-3])[:：]([0-5]\d)/.exec(text);
  const extend = /(?:延长到|延至|延长至|延到)\s*([01]?\d|2[0-3])[:：]([0-5]\d)/.exec(text);
  const delta = durationMinutes(text.replace(/半个?小时/g,'30分钟'));
  if (!direct && !extend && (!delta || !/整体顺延|顺延|延长/.test(text))) {
    return '请说明新的结束时间（如“联调延长到 15:45”），或说“整体顺延 30 分钟”从原定结束时间起算。';
  }
  const ordered=ctx.events.filter(e=>direct ? instant(e.start)>=ctx.now : e.start.startsWith(today))
    .sort((a,b)=>instant(a.start)-instant(b.start));
  const named=ordered.filter(e=>matches(e.title,text));
  const exact=named.filter(e=>text.includes(e.title));
  const candidates=exact.length ? exact : named;
  const recent=ordered.filter(e=>e.taskId && instant(e.start)<=ctx.now && !ctx.tasks.some(t=>t.id===e.taskId&&t.progress==='done'));
  const current=candidates.length===1 ? candidates[0] :
    !candidates.length && !direct && /^(?:请|帮我)?(?:整体顺延|顺延|延长)/.test(text) ?
      recent.findLast(e=>instant(e.end)<=ctx.now && instant(e.end)>=ctx.now-ctx.prefs.bufferMinutes*minute) ?? recent.at(-1) : undefined;
  if (!current) return '请指定要调整的日程名称和时间。';
  if (current.locked) return '「'+current.title+'」已锁定。请先手动解锁，或保留原安排。';
  const from=instant(current.start), end=instant(current.end);
  const first=movable(ctx,current);
  if (direct) {
    const day=direct[1] ? addDays(today,['今天','明天','后天'].indexOf(direct[1])) : current.start.slice(0,10);
    const start=at(day,direct[2].padStart(2,'0')+':'+direct[3]);
    return checked(ctx,[{...first,start:iso(start),end:iso(start+end-from)}],'按指定时间改期，保留时长和原事件。');
  }
  const target = extend ? at(today,extend[1].padStart(2,'0')+':'+extend[2]) : end+Number(delta)*minute;
  if (target<=end || target<=ctx.now || target-end>1440*minute || !Number.isFinite(target)) return '请提供晚于原定结束时间和当前时间的新时刻。';
  const changes: ChangeItem[]=[{...first,end:iso(target),extend:true}];
  let edge=target;
  for (const next of ordered.slice(ordered.indexOf(current)+1)) {
    const start=instant(next.start);
    if (start>=edge+ctx.prefs.bufferMinutes*minute) break;
    if (next.locked || start<ctx.now) return '「'+next.title+'」已锁定或已经开始，不能直接顺延。请另选时间。';
    edge=instant(next.end)+target-end;
    changes.push({...movable(ctx,next),start:iso(start+target-end),end:iso(edge)});
  }
  return checked(ctx,changes,'从原定结束时间起延长「'+current.title+'」'+(target-end)/minute+' 分钟，保留任务之间的缓冲。');
}

export function handleOverlap(ctx:Situation,id:string):Suggestion {
  const source=ctx.events.find(e=>e.id===id);
  if (!source) return '原日程已变化，请查看最新日历。';
  const affected=ctx.events.filter(e=>e.id!==id && instant(e.start)<instant(source.end) && instant(e.end)>instant(source.start));
  if (!affected.length) return '这组日程已不再重叠。';
  const moving=affected.every(e=>!e.locked) ? affected : !source.locked ? [source] : [];
  if (!moving.length) return '重叠日程已锁定。可手动解锁需要调整的日程，或保留现状。';
  const rest=ctx.events.filter(e=>!moving.includes(e));
  const items:ChangeItem[]=[];
  for (const e of moving.sort((a,b)=>a.start.localeCompare(b.start))) {
    if (instant(e.start)<ctx.now) return '已有日程开始，请先确认实际进度。';
    const change=firstFit(ctx,movable(ctx,e),instant(e.start),at(addDays(e.start.slice(0,10),1),'00:00'),
      instant(e.end)-instant(e.start),rest);
    if (!change) return blocked;
    rest.push({...e,start:change.start,end:change.end});
    items.push(change);
  }
  return checked(ctx,items,'避开「'+source.title+'」附近的重叠时段，保留原时长。');
}

export function parallel(ctx:Situation,text:string):Suggestion {
  const days=['今天','明天','后天'].filter(value=>text.includes(value));
  if (days.length>1) return '请指定一天安排并行活动。';
  const day=days[0] && addDays(date(ctx.now),['今天','明天','后天'].indexOf(days[0]));
  const hosts=ctx.events.filter(e=>e.parallel && instant(e.end)>ctx.now && matches(e.title,text) && (!day || e.start.startsWith(day)));
  if (hosts.length!==1) return '请指定一条已开启“允许并行”的日程。若有多段行程，请提供完整名称。';
  const host=hosts[0];
  // Offering parallel time alone is not evidence that a pairing is suitable.
  const audio=text.match(/听播客|听有声书|听音频/);
  const quiet=text.match(/学习|阅读|复习|看书|背单词/);
  const onTrain=/动车|高铁|火车|列车|乘车/.test(host.title);
  const walking=/散步|步行/.test(host.title);
  if ((!onTrain && !(walking && audio)) || (!quiet && !audio) ||
      /驾驶|开车|会议|通话|面试|骑车/.test(host.title+text)) {
    return '暂时无法确定这两项活动是否适合并行，原日程保持不变。';
  }
  const duration=durationMinutes(text.replace(/半个?小时/g,'30分钟'));
  const tasks=ctx.tasks.filter(t=>text.includes(t.title));
  if (tasks.length>1 || tasks.some(t=>!t.pending)) return '请指定一项待排期的学习任务。';
  const task=tasks[0];
  const minutes=duration ?? (!/分钟|小时/.test(text) ? task?.remainingMinutes : undefined);
  if (!minutes) return '请说明并行活动需要多少分钟。';
  const title=task?.title ?? (audio??quiet)![0];
  const item=firstFit(ctx,{title,start:'',end:'',taskId:task?.id,taskVersion:task?.version,
    effort:'light',parallelWith:host.id}, instant(host.start),instant(host.end),minutes*minute,ctx.events);
  return item ? {items:[item],reason:'「'+host.title+'」允许并行，可以在途中'+title+'，保持行程时间不变。'} : blocked;
}

export function continueTomorrow(ctx:Situation,tasks:LocalTask[]):Suggestion {
  const day=addDays(date(ctx.now),1);
  const items: ChangeItem[]=[];
  const rest=[...ctx.events];
  for (const task of tasks) {
    if (task.progress==='done' || !task.remainingMinutes || !task.pending) continue;
    const title=task.remainingWork ? task.title+' · '+task.remainingWork : task.title;
    const item=firstFit(ctx,{title,start:'',end:'',taskId:task.id,taskVersion:task.version,
      effort:ctx.constraints.get(task.id)?.effort??'deep'},at(day,'00:00'),at(addDays(day,1),'00:00'),
      task.remainingMinutes*minute,rest);
    if (!item) return '「'+task.title+'」明天无法在期限与作息限制内排下，请调整时长或期限。日历未变。';
    items.push(item);
    rest.push({id:'preview-'+task.id,calendarId:'local',timeZone:ctx.prefs.timeZone,source:'agent',
      title:item.title,start:item.start,end:item.end,taskId:task.id,parallel:false,locked:false,
      version:1,deleted:false,updatedAt:iso(ctx.now)});
  }
  return items.length ? checked(ctx,items,'按你确认的剩余工作量安排明天，保留原有日程。') : '暂无需要新排的时段。';
}
