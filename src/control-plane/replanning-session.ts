import {createHash, randomUUID} from 'node:crypto';
import {addDays, instant, nowInDefaultZone} from '../core/calendar-time.ts';
import type {Adjustment, Exchange, LocalEvent, TaskChange} from '../core/console-contracts.ts';
import {continueTomorrow, handleOverlap, parallel, shiftDay, type Situation, type Suggestion} from '../core/replanning.ts';
import {planPreferences} from '../core/planning.ts';
import {CalendarError, type ReplanningCalendar} from '../core/calendar-port.ts';
import {checkProgress, type TurnInput, type TurnIntent} from '../core/turn-intent.ts';
import type {ControlPlaneStore} from '../adapters/sqlite-store.ts';
import {interactionState, type Interaction} from './interaction.ts';
import {buildReview} from './review.ts';

type Entry = {plan:Adjustment; signature:string};
type Reply = Pick<Exchange,'text'|'kind'|'adjustment'|'overlapReply'|'resolved'> & Partial<Pick<Exchange,'writes'|'verified'|'outcome'>>;
type ProgressIntent = {changes:TaskChange[]; question?:string; clarifyIds?:string[]};
type Result = Reply|ProgressIntent|{task:string};
type Turn = {text:string; result:Result};
/** Reads one chat message as a constrained intent. Offline tests script the reply; a real model is bounded. */
export type Interpret = (input:TurnInput)=>Promise<TurnIntent>;
type ReviewContext = NonNullable<Interaction['review']>;
const turnKey=(eventId:string)=>'console:turn:'+eventId;
const plain=(text:string)=>text.replace(/\s+/g,'').toLowerCase();
/** A model argument that claims to repeat the user's words must appear in the message. */
const quoted=(text:string,part:string)=>plain(text).includes(plain(part));
const clockOf=(iso:string)=>nowInDefaultZone(instant(iso)).slice(5,16).replace('T',' ');

export function createReplanning(store:ControlPlaneStore, calendar:ReplanningCalendar, clock:()=>number, interpret:Interpret) {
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
    const text=buildReview(message,ctx.events,ctx.tasks,calendar.history,reasons,extras);
    const question=text.split('\n').at(-1)!;
    if (question.endsWith('？')) interaction.update(state=>{ state.focus={question,tasks:[]}; });
    return {...message,text};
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
      const question=progress.question ?? waiting.map(t=>'「'+t.title+'」').join('、')+'还需要多少时间？';
      // The question covers finished work it asks to reopen, which is never waiting for an estimate.
      interaction.update(state=>{
        state.review={...draft,ids,waiting:waiting.map(t=>t.id)};
        state.focus={question,tasks:[...new Set([...waiting.map(t=>t.id),...progress.clarifyIds??[]])]};
      });
      return {kind:'progress',text:summary+question};
    }
    interaction.update(state=>{ state.review=null; });
    return propose(continueTomorrow(ctx,all,continueOn(draft)),summary);
  }

  // Button protocol strings and an unverified write stay deterministic. null hands the text to planning.
  function gate(text:string):Reply|null|undefined {
    const pending=unresolved();
    if (pending) {
      if (text==='查看排期'||text==='核对日历') return verify(pending.plan);
      if (text==='已核对 '+pending.plan.id) return decide(pending.plan.id,'close');
      return {kind:'adjustment',text:'上次调整的结果还未核实，请先点击“核对日历”。'};
    }
    if (primaryPending() || /^(查看排期|已核对|确认 |拒绝 )/.test(text)) return null;
  }

  // Short per-turn references keep IDs out of the model's reply. An invented reference resolves to nothing.
  function reading(text:string) {
    const st=interaction.read();
    const ctx=state();
    const today=now().slice(0,10);
    const near=(e:LocalEvent)=>{
      const date=nowInDefaultZone(instant(e.start)).slice(0,10);
      return date>=addDays(today,-1) && date<=addDays(today,7);
    };
    const events=ctx.events.filter(e=>!e.deleted && near(e)).sort((a,b)=>instant(a.start)-instant(b.start));
    const taskRef=new Map(ctx.tasks.map((t,i)=>[t.id,'t'+(i+1)]));
    const eventRef=new Map(events.map((e,i)=>[e.id,'e'+(i+1)]));
    const ids=new Map([...taskRef,...eventRef].map(([id,ref])=>[ref,id]));
    const refOf=(id?:string)=>id===undefined ? undefined : taskRef.get(id);
    const offered=entries.at(-1)?.plan;
    const plan=store.latestPlan();
    const input:TurnInput={
      text, now:now().slice(0,16).replace('T',' '),
      focus:st.focus?.question ?? null,
      planning:st.goal ? st.goal.messages.at(-1)?.question ?? '' : null,
      review:st.review && {date:st.review.date,continueOn:st.review.continueOn},
      waiting:(st.review?.waiting ?? []).flatMap(id=>refOf(id) ?? []),
      proposal:offered?.status==='offered' ?
        {kind:'adjustment',tasks:[...new Set(offered.items.flatMap(i=>refOf(i.taskId) ?? []))]} :
        plan?.status==='offered' ? {kind:'plan',goal:plan.goal.goal} : null,
      overlap:st.overlaps.length>0,
      tasks:ctx.tasks.map(t=>({ref:taskRef.get(t.id)!,title:t.title,progress:t.progress,
        actualMinutes:t.actualMinutes,remainingMinutes:t.remainingMinutes,pending:t.pending})),
      events:events.map(e=>({ref:eventRef.get(e.id)!,title:e.title,start:clockOf(e.start),end:clockOf(e.end),
        task:refOf(e.taskId) ?? null,locked:e.locked,parallel:e.parallel})),
    };
    return {input,resolve:(ref:string)=>ids.get(ref)};
  }

  function ask(question:string,tasks:string[]=[]):Reply {
    interaction.update(state=>{ state.focus={question,tasks}; });
    return {kind:'progress',text:question};
  }

  // The model's reading only selects a handler and its arguments. Every effect is checked here.
  function dispatch(intent:TurnIntent,text:string,eventId:string,resolve:(ref:string)=>string|undefined):Result|undefined {
    const asked=interaction.update(state=>{
      const value={focus:state.focus,shift:state.shift};
      state.focus=null;
      state.shift=null;
      return value;
    });
    const st=interaction.read();
    const offered=entries.at(-1)?.plan;
    const open=st.overlaps.at(-1);
    switch (intent.kind) {
    case 'goal': return;
    case 'task':
      return quoted(text,intent.title) ? {task:intent.title} : ask('请说一下要记下的事情名称。');
    case 'keep':
      // An unanswered overlap prompt is answered before any proposal.
      if (open) return answerOverlap(open.runId,'keep',text);
      if (offered?.status==='offered') return decide(offered.id,'reject');
      if (st.goal || store.latestPlan()?.status==='offered') return;
      return {kind:'adjustment',text:'已保留原安排。'};
    case 'overlap':
      return open ? answerOverlap(open.runId,'adjust',text) : {kind:'adjustment',text:'当前没有等待处理的重叠日程。'};
    case 'confirm':
      if (offered?.status!=='offered') return;
      return {kind:'adjustment',text:'请在具体调整方案上点击“确认调整”。日历未变。'};
    case 'review': {
      const message=review({kind:'review',runId:eventId,user:text,text:'',at:now(),elapsedMs:0,writes:0,verified:0,outcome:'review'});
      return {kind:'review',text:message.text};
    }
    case 'extra': {
      if (!quoted(text,intent.text)) return ask('请说一下计划外收获的内容。');
      const key='extras:'+now().slice(0,10);
      const values:string[]=JSON.parse(store.getMeta(key)??'[]');
      if (!values.includes(intent.text)) store.setMeta(key,JSON.stringify([...values,intent.text]));
      return {kind:'progress',text:'已记录今天的计划外收获。'};
    }
    case 'delete': return {kind:'adjustment',text:'我没有删除权限。你可以打开日历中的日程，手动删除或恢复。'};
    case 'ask': return ask(intent.question);
    case 'shift': {
      const ctx=state();
      const event=intent.event===undefined ? undefined : resolve(intent.event);
      if (intent.event!==undefined && !event) return propose('请指定要调整的日程名称和时间。');
      const bound=asked.shift && (!event || event===asked.shift.eventId) ? asked.shift : undefined;
      if (bound) {
        const e=ctx.events.find(e=>e.id===bound.eventId);
        if (!e || e.version!==bound.version || ctx.tasks.find(t=>t.id===e.taskId)?.version!==bound.taskVersion) {
          return propose('原日程或任务进度已变化，请重新指定要调整的日程。');
        }
      }
      return propose(shiftDay(ctx,{event,minutes:intent.minutes,until:intent.until,time:intent.time,
        day:intent.day && ['今天','明天','后天'].indexOf(intent.day)},bound?.eventId));
    }
    case 'parallel': {
      const host=resolve(intent.host);
      const task=intent.task===undefined ? undefined : resolve(intent.task);
      if (!host || (intent.task!==undefined && !task)) return propose('请指定一条已开启“允许并行”的日程和要安排的任务。');
      const activity=intent.activity && quoted(text,intent.activity) ? intent.activity : undefined;
      return propose(parallel(state(),{host,task,activity,minutes:intent.minutes,
        fit:{host:intent.hostKind,activity:intent.activityKind}}));
    }
    case 'continue': {
      const draft=reviewContext();
      if (draft.waiting.length) return {kind:'progress',text:'请先确认复盘中未确定的剩余工作量。'};
      return propose(continueTomorrow(state(),calendar.tasks(),continueOn(draft)));
    }
    case 'progress': return progress(intent,text,eventId,resolve,asked.focus?.tasks ?? []);
    }
  }

  function progress(intent:Extract<TurnIntent,{kind:'progress'}>,text:string,eventId:string,
    resolve:(ref:string)=>string|undefined,answered:string[]):Reply|ProgressIntent {
    const tasks=calendar.tasks();
    const find=(ref:string)=>tasks.find(t=>t.id===resolve(ref));
    const claims=intent.items.flatMap(({task,...claim})=>{
      const found=find(task);
      return found ? [{...claim,task:found}] : [];
    });
    const unknown=claims.length<intent.items.length || !!intent.ask?.tasks.some(ref=>!find(ref));
    const named='请说一下完整任务名和对应的进度或时长。';
    if (unknown && !claims.length) return ask(named);
    // An answer to the last question may reopen the tasks it asked about.
    const checked=checkProgress(text,claims,intent.ask && {
      question:intent.ask.question,tasks:intent.ask.tasks.flatMap(ref=>find(ref) ?? []),
    },answered);
    const question=[checked.question,unknown ? named : undefined].filter(Boolean).join(' ') || undefined;
    const [only]=checked.changes;
    // Without review context, "still needs 30 minutes" during a running slot may mean extend it. Ask once.
    if (!reviewContext().ids.length && !question && checked.changes.length===1 && (only.remainingMinutes ?? 0)>0 &&
      !only.progress && only.actualMinutes===undefined && !answered.includes(only.id)) {
      const active=calendar.agenda().events.filter(e=>e.taskId===only.id &&
        instant(e.start)<=clock() && instant(e.end)>=clock()-store.getHardPreferences().bufferMinutes*60000);
      if (active.length===1) {
        const {id,version}=active[0];
        interaction.update(state=>{ state.shift={eventId:id,version,taskVersion:only.version}; });
        return ask('「'+active[0].title+'」要从原定结束时间顺延，还是记录剩余工作？请说明顺延分钟数或新的结束时间。',[only.id]);
      }
    }
    return {
      changes:checked.changes.map((change,i)=>({...change,requestId:createHash('sha256')
        .update(JSON.stringify([eventId,i])).digest('hex')})),
      ...question ? {question} : {},
      ...checked.clarifyIds ? {clarifyIds:checked.clarifyIds} : {},
    };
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
  const remember=<T extends Result|null|undefined>(key:string,text:string,value:T):T=>{
    if (value) store.setMeta(key,JSON.stringify({text,result:value}));
    return value;
  };
  // The model is read outside any transaction. A replayed turn reuses its recorded result without asking again.
  async function receive(text:string,eventId:string):Promise<Reply|undefined> {
    const key=turnKey(eventId);
    const saved:Turn|null=JSON.parse(store.getMeta(key)??'null');
    if (saved && saved.text!==text) throw new CalendarError('同一消息编号不能用于不同内容');
    let result=saved?.result;
    if (!result) {
      const gated=transact(()=>remember(key,text,gate(text)));
      if (gated===null) return;
      if (gated) result=gated;
      else {
        const {input,resolve}=reading(text);
        let intent:TurnIntent;
        try { intent=await interpret(input); }
        catch { return {kind:'progress',text:'没能理解这条消息。请换个说法，或在任务和日历中直接编辑。日历未变。'}; }
        result=transact(()=>remember(key,text,dispatch(intent,text,eventId,resolve)));
        if (!result) return;
      }
    }
    if ('task' in result) {
      const title=result.task;
      calendar.saveTask({requestId:'chat-'+createHash('sha256').update(eventId).digest('hex'),title});
      return transact(()=>remember<Reply>(key,text,{kind:'task',text:'已记下待排期任务「'+title+'」，日历未变。'}));
    }
    if (!('changes' in result)) return result;
    const intent=result;
    if (intent.changes.length) calendar.saveProgress(intent.changes);
    return transact(()=>remember(key,text,recordProgress(intent)));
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
