import {createHash, randomUUID} from 'node:crypto';
import {addDays, instant, nowInDefaultZone} from '../core/calendar-time.ts';
import type {Adjustment, Exchange, TaskChange} from '../core/console-contracts.ts';
import {continueTomorrow, handleOverlap, parallel, shiftDay, type Situation, type Suggestion} from '../core/replanning.ts';
import {planPreferences} from '../core/planning.ts';
import {CalendarError, type ReplanningCalendar} from '../core/calendar-port.ts';
import type {ControlPlaneStore} from '../adapters/sqlite-store.ts';
import {interactionState, type Interaction} from './interaction.ts';
import {buildReview, parseProgress} from './review.ts';

type Entry = {plan:Adjustment; signature:string};
type Reply = Pick<Exchange,'text'|'kind'|'adjustment'|'overlapReply'|'resolved'> & Partial<Pick<Exchange,'writes'|'verified'|'outcome'>>;
type ProgressIntent = {changes:TaskChange[]; question?:string; clarifyIds?:string[]};
type Turn = {text:string; result:Reply|ProgressIntent};
type ReviewContext = NonNullable<Interaction['review']>;
const turnKey=(eventId:string)=>'console:turn:'+eventId;

export function createReplanning(store:ControlPlaneStore, calendar:ReplanningCalendar, clock:()=>number) {
  const interaction=interactionState(store);
  let entries: Entry[]=JSON.parse(store.getMeta('adjustments') ?? '[]');
  const save=()=>store.setMeta('adjustments',JSON.stringify(entries));
  const now=()=>nowInDefaultZone(clock());
  const unresolved=()=>entries.find(({plan})=>plan.status==='writing'||plan.status==='unresolved');
  const primaryPending=()=>['writing','unresolved'].includes(store.latestPlan()?.status??'');
  const signature=(ctx:Situation)=>createHash('sha256').update(JSON.stringify([
    ctx.events.map(e=>[e.id,e.version]),ctx.tasks.map(t=>[t.id,t.version]),
    ctx.prefs,store.getSoftStyleMemory().notes,[...ctx.constraints],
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
    entries.push({plan,signature:signature(state())});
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
    let events:ReturnType<ReplanningCalendar['readAdjustment']>;
    try { events=calendar.readAdjustment(plan.id); } catch { /* Keep the write barrier in place. */ }
    const checked=plan.items.filter((item,i)=>{
      const e=events?.[i];
      return e && !e.deleted && e.id===ids[i] && (!item.id||e.id===item.id) && e.title===item.title &&
        e.start===item.start && e.end===item.end && (!item.taskId || e.taskId===item.taskId);
    });
    const done=ids.length===plan.items.length && checked.length===plan.items.length;
    // The receipt proves which revision committed, even if the owner later edited it.
    const current=calendar.agenda();
    const later=done && events?.filter(e=>[...current.events,...current.deleted].some(x=>x.id===e.id && x.version>e.version));
    const note=later && later.length ? '其中 '+later.length+' 项后来又被修改或删除，已保留后续操作。' : '';
    plan.status=done?'done':'unresolved';
    plan.appliedIds=ids;
    save();
    return {kind:'adjustment',outcome:plan.status,verified:checked.length,text:done ?
      '已逐项回读并核对 '+checked.length+' 项安排。'+plan.reason+note :
      '写入结果未能全部核实，已停止写入。请核对日历，核对时不会补写。手动检查后可以单独结案。'};
  }
  function decide(id:string,action:'confirm'|'reject'|'verify'|'close'):Reply {
    const entry=entries.find(e=>e.plan.id===id);
    const plan=entry?.plan;
    const stale:Reply={text:'该调整已处理或已失效，日历未变。',kind:'adjustment',outcome:'stale'};
    if (!entry || !plan) return stale;
    if (action==='close') {
      if (plan.status!=='unresolved'||unresolved()!==entry) return stale;
      const checked=verify(plan);
      if (plan.status!=='unresolved') return checked;
      plan.status='closed';
      save();
      return {kind:'adjustment',outcome:'closed',text:'已手动结案。仍未核实的项目保留记录，未计为成功，也没有补写。'};
    }
    if (action==='verify' && unresolved()===entry) return verify(plan);
    if (action==='verify'||plan.status!=='offered'||unresolved()||primaryPending()) return stale;
    if (action==='reject') {
      plan.status='rejected';
      save();
      return {text:'已保留原安排。',kind:'adjustment'};
    }
    const ctx=state();
    if (entry.signature!==signature(ctx)) {
      invalidate();
      return {...stale,text:'日历、任务或偏好已变化，请重新确认最新方案。日历未变。'};
    }
    plan.status='writing';
    save();
    try {
      calendar.applyAdjustment(plan,id,ctx.prefs,ctx.constraints);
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
    const today=now().slice(0,10);
    const date=message.reviewThrough ?? message.at?.slice(0,10) ?? today;
    interaction.update(state=>{
      if (message.reviewFrom || !state.review) {
        const next=addDays(date,1);
        state.review={date,continueOn:next>today ? next : today,ids:[],waiting:[]};
      }
    });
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
  // Each overlap prompt is answered once, whether by text or by its buttons.
  function answerOverlap(runId:string,choice:'keep'|'adjust',answer:string):Reply|undefined {
    const open=interaction.update(state=>{
      const found=state.overlaps.find(o=>o.runId===runId);
      state.overlaps=state.overlaps.filter(o=>o.runId!==runId);
      return found;
    });
    if (!open) return;
    const reply:Reply=choice==='keep' ? {kind:'overlap',resolved:true,text:'保留这次重叠安排。'} : overlap(open.eventId);
    return {...reply,overlapReply:{runId,answer}};
  }
  // Without an evening review, feedback starts a context for today. An open context survives midnight.
  function reviewContext(): ReviewContext {
    const date=now().slice(0,10);
    return interaction.read().review ?? {date,continueOn:addDays(date,1),ids:[],waiting:[]};
  }
  // A late answer cannot schedule into a day that has already passed.
  const continueOn=(review:ReviewContext)=>review.continueOn>now().slice(0,10) ? review.continueOn : now().slice(0,10);
  function recordProgress(progress:ProgressIntent):Reply {
    invalidate();
    const ctx=state();
    const draft=reviewContext();
    const ids=[...new Set([...draft.ids,...progress.changes.map(c=>c.id!),...progress.clarifyIds??[]])];
    const all=ctx.tasks.filter(t=>ids.includes(t.id));
    const updated=all.filter(t=>progress.changes.some(c=>c.id===t.id));
    const labels={done:'已完成',partial:'部分完成',unknown:'进度未知','not-started':'未开始'};
    const summary=updated.length ? '已记录以下进度。\n'+updated.map(t=>'「'+t.title+'」'+labels[t.progress]+
      (t.actualMinutes==null?'':'，实际 '+t.actualMinutes+' 分钟')+
      (t.remainingMinutes==null || t.progress==='done'?'':'，剩余 '+t.remainingMinutes+' 分钟')).join('。\n')+'。\n' : '';
    const waiting=all.filter(t=>t.progress!=='done' && (t.remainingMinutes==null ||
      progress.clarifyIds?.includes(t.id) || (draft.waiting.includes(t.id) && !updated.includes(t))));
    if (progress.question || waiting.length) {
      interaction.update(state=>{ state.review={...draft,ids,waiting:waiting.map(t=>t.id)}; });
      const question=progress.question ?? waiting.map(t=>'「'+t.title+'」').join('、')+'还需要多少时间？';
      return {kind:'progress',text:summary+question};
    }
    interaction.update(state=>{ state.review=null; });
    return propose(continueTomorrow(ctx,all,continueOn(draft)),summary);
  }

  function route(text:string,eventId:string):Reply|ProgressIntent|undefined {
    const pending=unresolved();
    if (pending) {
      if (text==='查看排期'||text==='核对日历') return verify(pending.plan);
      if (text==='已核对 '+pending.plan.id) return decide(pending.plan.id,'close');
      return {kind:'adjustment',text:'上次调整的结果还未核实，请先点击“核对日历”。'};
    }
    if (primaryPending() || /^(查看排期|已核对|确认 |拒绝 )/.test(text)) return;
    const open=interaction.read().overlaps.at(-1);
    if (open && /^(?:暂时不用|帮我调整)[。！!]?$/.test(text)) {
      return answerOverlap(open.runId,text.startsWith('暂时不用') ? 'keep' : 'adjust',text);
    }
    const offered=entries.at(-1)?.plan;
    if (offered?.status==='offered') {
      if (/^(暂时不用|保持原计划|拒绝|取消|取消调整|不用了|不确认|不同意|算了)[。！!]?$/.test(text)) {
        interaction.update(state=>{ state.shift=null; });
        return decide(offered.id,'reject');
      }
      if (/^(好|好的|同意|确认|确认调整|可以|确定|行|是)[。！!]?$/.test(text)) {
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
    const bound=interaction.update(state=>{
      const value=state.shift;
      state.shift=null;
      return value;
    });
    if (/不要顺延|不顺延|不用调整|保持原计划/.test(text)) {
      invalidate();
      return {kind:'adjustment',text:'已保留原安排。'};
    }
    // Preserve a planning conversation when its topic happens to contain a command word.
    if (interaction.read().goal || /截止|(?:点(?:半|\d+分)?|[:：]\d\d)\s*(?:之|以)?前/.test(text)) return;
    if (/顺延|延长|延至|延到|再给我|(?<!迁)移到|挪到|改到|改期到/.test(text)) {
      const ctx=state();
      if (bound) {
        const e=ctx.events.find(e=>e.id===bound.eventId);
        if (!e || e.version!==bound.version || ctx.tasks.find(t=>t.id===e.taskId)?.version!==bound.taskVersion) {
          return propose('原日程或任务进度已变化，请重新指定要调整的日程。');
        }
      }
      return propose(shiftDay(ctx,text,bound?.eventId));
    }
    if (/并行(?!计算|编程|处理|算法|开发)|(?:动车|高铁|列车|火车)上|(?:乘车|散步|步行)时/.test(text)) {
      return propose(parallel(state(),text));
    }
    const tasks=calendar.tasks();
    if (!tasks.length) return;
    const draft=reviewContext();
    if (/^(?:安排明天|明天续排|安排剩余工作)[。！]?$/.test(text)) {
      if (draft.waiting.length) return {kind:'progress',text:'请先确认复盘中未确定的剩余工作量。'};
      return propose(continueTomorrow(state(),tasks,continueOn(draft)));
    }
    const targets=offered?.status==='offered' ? [...new Set(offered.items.map(i=>i.taskId))] : draft.waiting;
    const subject=targets.length===1 && tasks.find(t=>t.id===targets[0]);
    let correction=text;
    if (subject && /^(刚刚|刚才|已经|我)*(做完了|完成了|写完了)[。！]?$/.test(text)) {
      correction=subject.title+'已完成';
    } else if (subject && draft.waiting.includes(subject.id) &&
      /^(还需要|还需|还要|剩余|还剩)?\s*(?:半个?小时|[\d.一二两三四五六七八九十]+\s*(?:分钟|小时))[。！]?$/.test(text)) {
      correction=subject.title+(/^(还|剩)/.test(text)?'':'剩余')+text;
    }
    const progress=parseProgress(correction,tasks);
    if (!progress) return;
    if (!draft.ids.length && !progress.question && progress.changes.length===1 &&
      /还需|还要/.test(text) && !/实际|明天|剩余|复盘/.test(text)) {
      const active=calendar.agenda().events.filter(e=>e.taskId===progress.changes[0].id &&
        instant(e.start)<=clock() && instant(e.end)>=clock()-store.getHardPreferences().bufferMinutes*60000);
      if (active.length===1) {
        const {id,version}=active[0];
        interaction.update(state=>{ state.shift={eventId:id,version,taskVersion:progress.changes[0].version}; });
        return {kind:'progress',text:'「'+active[0].title+'」要从原定结束时间顺延，还是记录剩余工作？请说明顺延分钟数或新的结束时间。'};
      }
    }
    return {...progress,changes:progress.changes.map((c,i)=>({...c,requestId:createHash('sha256')
      .update(JSON.stringify([eventId,i])).digest('hex')}))};
  }

  // Persist the exact versioned intent before crossing into calendar.sqlite. Retrying
  // it reuses the calendar's receipt. The resulting proposal and reply commit together.
  // The durable reply is released only after conversation.sqlite has the visible turn.
  function transact<T>(fn:()=>T):T {
    try { return store.atomic(fn); }
    catch (error) {
      entries=JSON.parse(store.getMeta('adjustments')??'[]');
      throw error;
    }
  }
  function receive(text:string,eventId:string):Reply|undefined {
    const key=turnKey(eventId);
    const saved:Turn|null=JSON.parse(store.getMeta(key)??'null');
    if (saved && saved.text!==text) throw new CalendarError('同一消息编号不能用于不同内容');
    const result=saved?.result ?? transact(()=>{
      const value=route(text,eventId);
      if (value) store.setMeta(key,JSON.stringify({text,result:value}));
      return value;
    });
    if (!result || !('changes' in result)) return result;
    if (result.changes.length) calendar.saveProgress(result.changes);
    return transact(()=>{
      const reply=recordProgress(result);
      store.setMeta(key,JSON.stringify({text,result:reply}));
      return reply;
    });
  }
  // A button answer is stored like a turn, so a retry after a crash replays the same reply.
  function resolveOverlap(runId:string,choice:'keep'|'adjust'):Reply|undefined {
    const key=turnKey('overlap:'+runId);
    const saved:Turn|null=JSON.parse(store.getMeta(key)??'null');
    if (saved) return saved.result as Reply;
    return transact(()=>{
      const reply=answerOverlap(runId,choice,choice==='keep' ? '暂时不用，保留这次重叠安排。' : '请帮我调整。');
      if (reply) store.setMeta(key,JSON.stringify({text:choice,result:reply}));
      return reply;
    });
  }
  return {receive,review,decide,unresolved,resolveOverlap,plans:()=>entries.map(entry=>entry.plan),
    noticeOverlap:(runId:string,eventId:string)=>interaction.update(state=>{ state.overlaps.push({runId,eventId}); }),
    // A prompt committed here but never shown in the conversation cannot be answered.
    keepOverlaps:(shown:(runId:string)=>boolean)=>interaction.update(state=>{
      state.overlaps=state.overlaps.filter(o=>shown(o.runId));
    }),
    delivered:(eventId:string)=>store.clearMeta(turnKey(eventId))};
}
