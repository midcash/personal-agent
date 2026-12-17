import {createHash, randomUUID} from 'node:crypto';
import {instant, nowInDefaultZone} from '../core/calendar-time.ts';
import type {Adjustment, Exchange} from '../core/console-contracts.ts';
import {continueTomorrow, handleOverlap, parallel, shiftDay, type Situation, type Suggestion} from '../core/replanning.ts';
import {planPreferences} from '../core/planning.ts';
import {CalendarError, type consoleCalendar} from '../adapters/console-calendar.ts';
import type {ControlPlaneStore} from '../adapters/sqlite-store.ts';
import {buildReview, parseProgress} from './review.ts';

type Entry = {plan:Adjustment; signature:string};
type Reply = Pick<Exchange,'text'|'kind'|'adjustment'> & Partial<Pick<Exchange,'writes'|'verified'|'outcome'>>;
type Calendar = ReturnType<typeof consoleCalendar>;

export function createReplanning(store:ControlPlaneStore, calendar:Calendar, clock:()=>number) {
  const entries: Entry[]=JSON.parse(store.getMeta('adjustments') ?? '[]');
  const save=()=>store.setMeta('adjustments',JSON.stringify(entries));
  const now=()=>nowInDefaultZone(clock());
  const unresolved=()=>entries.find(({plan})=>plan.status==='writing'||plan.status==='unresolved');
  const primaryPending=()=>['writing','unresolved'].includes(store.latestPlan()?.status??'');
  const signature=()=>createHash('sha256').update(JSON.stringify([
    calendar.agenda().events.map(e=>[e.id,e.version]),
    calendar.tasks().map(t=>[t.id,t.version]),store.getHardPreferences(),store.getSoftStyleMemory().notes,
  ])).digest('hex');

  function state():Situation {
    const constraints:Situation['constraints']=new Map();
    const prefs=store.getHardPreferences();
    for (const plan of store.listPlans()) {
      const overrides={...plan.goal.constraints};
      for (const key of Object.keys(overrides) as (keyof typeof overrides)[]) {
        if (JSON.stringify(plan.base[key])!==JSON.stringify(prefs[key])) delete overrides[key];
      }
      const preferences=planPreferences(prefs,{...plan.goal,constraints:overrides});
      for (const slot of plan.slots) if (slot.status==='verified') {
        constraints.set(slot.key,{deadline:plan.deadline,effort:slot.effort,preferences});
      }
    }
    return {now:clock(),events:calendar.agenda().events,tasks:calendar.tasks(),prefs,constraints};
  }
  function invalidate() {
    const prior=entries.at(-1)?.plan;
    if (prior?.status==='offered') {
      prior.status='invalid';
      save();
    }
  }
  function propose(result:Suggestion, prefix=''):Reply {
    invalidate();
    if (typeof result==='string') return {text:prefix+result,kind:'progress'};
    const plan:Adjustment={...result,id:randomUUID(),status:'offered',createdAt:now()};
    entries.push({plan,signature:signature()});
    save();
    return {text:prefix+result.reason+' 确认前不改动日历。',kind:'adjustment',adjustment:plan.id};
  }
  function verify(plan:Adjustment):Reply {
    let ids:string[]|undefined;
    try { ids=calendar.findAdjustment(plan.id); } catch {
      plan.status='unresolved';
      save();
      return {kind:'adjustment',text:'无法读取日历回执，已停止写入，请稍后再核对。'};
    }
    if (!ids) {
      // A local receipt and every item commit in one transaction. Never resubmit on recovery.
      plan.status='invalid';
      save();
      return {text:'未查到这组变更的提交记录，未补写。请重新提出安排。',kind:'adjustment'};
    }
    let events:ReturnType<Calendar['readAdjustment']>;
    try { events=calendar.readAdjustment(plan.id); } catch { /* Keep the write barrier in place. */ }
    const checked=plan.items.filter((item,i)=>{
      const e=events?.[i];
      return e && !e.deleted && e.id===ids[i] && (!item.id||e.id===item.id) && e.title===item.title &&
        e.start===item.start && e.end===item.end && (!item.taskId || e.taskId===item.taskId);
    });
    const done=checked.length===plan.items.length;
    plan.status=done?'done':'unresolved';
    plan.appliedIds=ids;
    save();
    return {kind:'adjustment',outcome:plan.status,verified:checked.length,text:done ?
      '已逐项回读并核对 '+checked.length+' 项安排。'+plan.reason :
      '写入结果未能全部核实，已停止写入。请核对日历，核对时不会补写。'};
  }
  function decide(id:string,action:'confirm'|'reject'|'verify'):Reply {
    const entry=entries.find(e=>e.plan.id===id);
    const plan=entry?.plan;
    const stale:Reply={text:'该调整已处理或已失效，日历未变。',kind:'adjustment',outcome:'stale'};
    if (!entry || !plan) return stale;
    if (action==='verify' && unresolved()===entry) return verify(plan);
    if (action==='verify'||plan.status!=='offered'||unresolved()||primaryPending()) return stale;
    if (action==='reject') {
      plan.status='rejected';
      save();
      return {text:'已保留原安排。',kind:'adjustment'};
    }
    if (entry.signature!==signature()) {
      invalidate();
      return {...stale,text:'日历、任务或偏好已变化，请重新确认最新方案。日历未变。'};
    }
    plan.status='writing';
    save();
    try {
      calendar.applyAdjustment(plan,id,store.getHardPreferences());
    } catch (error) {
      if (error instanceof CalendarError) {
        plan.status='invalid';
        save();
        return {...stale,text:error.message+'。未改动日历。'};
      }
      // A transport error after commit is not evidence that no events changed.
    }
    return {...verify(plan),writes:plan.items.length};
  }
  function review(message:Exchange) {
    const ctx=state();
    const reasons:Record<string,string>={};
    for (const {plan} of entries) if (plan.status==='done') {
      for (const id of plan.appliedIds??[]) reasons[id]=plan.reason;
    }
    const extras:string[]=JSON.parse(store.getMeta('extras:'+message.at?.slice(0,10))??'[]');
    return {...message,text:buildReview(message,ctx.events,ctx.tasks,calendar.history,reasons,extras)};
  }
  function overlap(id:string):Reply {
    if (unresolved() || primaryPending()) return {kind:'adjustment',text:'请先核对未决日程。'};
    return propose(handleOverlap(state(),id));
  }
  function receive(text:string,eventId:string):Reply|undefined {
    const pending=unresolved();
    if (pending) {
      if (text==='查看排期'||text==='核对日历') return verify(pending.plan);
      return {kind:'adjustment',text:'上次调整的结果还未核实，请先点击“核对日历”。'};
    }
    if (primaryPending() || /^(查看排期|已核对|确认 |拒绝 )/.test(text)) return;
    const offered=entries.at(-1)?.plan;
    if (offered?.status==='offered') {
      if (/^(暂时不用|保持原计划|拒绝|取消调整|不用了|算了)[。！]?$/.test(text)) return decide(offered.id,'reject');
      if (/^(好|好的|同意|确认|确认调整|可以|确定|行|是)[。！]?$/.test(text)) {
        return {kind:'adjustment',text:'请在具体调整方案上点击“确认调整”。日历未变。'};
      }
    }
    if (/^(?:今天的?复盘|今日复盘|复盘(?:今天|今日)?|开始复盘)[。！]?$/.test(text)) {
      const message=review({kind:'review',runId:eventId,user:text,text:'',at:now(),elapsedMs:0,writes:0,verified:0,outcome:'review'});
      return {kind:'review',text:message.text};
    }
    const extra=/^计划外(?:收获)?[：:]\s*(.{1,120})$/.exec(text);
    if (extra) {
      const key='extras:'+now().slice(0,10);
      const values:string[]=JSON.parse(store.getMeta(key)??'[]');
      if (!values.includes(extra[1])) store.setMeta(key,JSON.stringify([...values,extra[1]]));
      return {kind:'progress',text:'已记录今天的计划外收获。'};
    }
    if (/删除日程|删掉|删除.*(?:会议|任务|安排|日程)/.test(text)) {
      return {kind:'adjustment',text:'我没有删除权限。你可以打开日历中的日程，手动删除或恢复。'};
    }
    if (/不要顺延|不顺延|不用调整|保持原计划/.test(text)) {
      invalidate();
      return {kind:'adjustment',text:'已保留原安排。'};
    }
    if (/顺延|延长|延至|延到|再给我|移到|挪到|改到|改期到/.test(text)) {
      return propose(shiftDay(state(),text));
    }
    if (/并行|动车上|高铁上|列车上|火车上|乘车时|散步时|步行时/.test(text)) return propose(parallel(state(),text));
    const tasks=calendar.tasks();
    if (!tasks.length) return;
    if (/^(?:安排明天|明天续排|安排剩余工作)[。！]?$/.test(text)) return propose(continueTomorrow(state(),tasks));
    const only=offered?.status==='offered' && offered.items.length===1 && offered.items[0].taskId;
    const subject=only && tasks.find(t=>t.id===only);
    const correction=subject && /^(刚刚|刚才|已经|我)*(做完了|完成了|写完了)[。！]?$/.test(text) ?
      subject.title+'已完成' : text;
    const progress=parseProgress(correction,tasks);
    if (!progress) return;
    if (!progress.changes.length) return {kind:'progress',text:progress.question??'请确认要更新的任务。'};
    if (progress.changes.length===1 && /还需|还要/.test(text) && !/实际|明天|剩余|复盘/.test(text)) {
      const active=calendar.agenda().events.some(e=>e.taskId===progress.changes[0].id &&
        instant(e.start)<=clock() && instant(e.end)>=clock()-store.getHardPreferences().bufferMinutes*60000);
      if (active) return {kind:'progress',text:'现在要从原定结束时间顺延，还是记录剩余工作？请说“整体顺延 30 分钟”或“任务名剩余 30 分钟”。'};
    }
    const changes=progress.changes.map((c,i)=>({...c,requestId:createHash('sha256').update(JSON.stringify([eventId,i])).digest('hex')}));
    calendar.saveProgress(changes);
    invalidate();
    const ctx=state();
    const updated=ctx.tasks.filter(t=>changes.some(c=>c.id===t.id));
    const labels={done:'已完成',partial:'部分完成',unknown:'进度未知','not-started':'未开始'};
    const summary='已记录以下进度。\n'+updated.map(t=>'「'+t.title+'」'+labels[t.progress]+
      (t.actualMinutes==null?'':'，实际 '+t.actualMinutes+' 分钟')+
      (t.remainingMinutes==null || t.progress==='done'?'':'，剩余 '+t.remainingMinutes+' 分钟')).join('。\n')+'。\n';
    if (progress.question) return {kind:'progress',text:summary+progress.question};
    const missing=updated.filter(t=>t.pending && t.remainingMinutes===undefined);
    if (missing.length) return {kind:'progress',text:summary+missing.map(t=>'「'+t.title+'」').join('、')+'还需要多少时间？'};
    return propose(continueTomorrow(ctx,updated),summary);
  }

  return {receive,review,overlap,decide,unresolved,plans:()=>entries.map(entry=>entry.plan)};
}
