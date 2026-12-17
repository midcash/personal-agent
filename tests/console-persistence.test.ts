import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, onTestFinished, test} from 'vitest';
import type {SessionState, Summary} from '../src/core/console-contracts.ts';
import {createConsole} from '../src/runtime/console/routes.ts';

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(),'cm-restart-'));
  const start = (development: boolean) => createConsole({
    development, dataDir, diagnostics:development, log:()=>{},
    env:development ? {} : {DEEPSEEK_API_KEY:'test-no-network',DEEPSEEK_BASE_URL:'http://127.0.0.1:1'},
  });
  let app = start(true);
  onTestFinished(async () => {
    await app.close();
    rmSync(dataDir,{recursive:true,force:true});
  });
  async function send<T=SessionState>(suffix:string, payload?:object, method:'GET'|'POST'|'PATCH'=payload?'POST':'GET', status=200) {
    const response = await app.inject({url:'/api/console/sessions'+suffix,method,payload});
    expect(response.statusCode,response.body).toBe(status);
    return response.json<T>();
  }
  return {
    send, list:()=>send<Summary[]>(''),
    restart:async (development=true)=>{await app.close(); app=start(development); await app.ready();},
  };
}

test('REC-02 / REC-04: recover pending receipt from independent calendar without resubmitting writes',async()=>{
  const {send,restart}=fixture();
  const initial=await send('',{scenario:'CAL-01'});
  const path='/'+initial.id;
  const {id,version}=initial.plans[0];
  const action={eventId:randomUUID(),proposalId:id,version,action:'confirm'};
  await send(path+'/faults',{kind:'lost-read'});
  const partial=await send(path+'/actions',action);
  expect(partial.status).toBe('unresolved');
  expect(partial.calendar.events.filter(e=>e.source==='agent')).toHaveLength(1);
  await restart();
  const recovered=await send(path);
  expect(recovered.messages).toEqual(partial.messages);
  expect(recovered.plans).toEqual(partial.plans);
  expect((await send(path+'/actions',action)).status).toBe('unresolved');
  const checked=await send(path+'/messages',{text:'查看排期',eventId:randomUUID()});
  expect(checked.messages.at(-1)).toMatchObject({writes:0,verified:1});
  expect(checked.status).toBe('partial');
  expect(checked.calendar).toEqual(partial.calendar);
});

test('REC-03: after a progress change and restart an old proposal cannot create events',async()=>{
  const {send,restart}=fixture();
  const initial=await send('',{});
  const path='/'+initial.id;
  const message={text:'有空研究一下 MCP 协议',eventId:randomUUID()};
  const task=(await send(path+'/messages',message)).tasks[0];
  const plan=(await send(path+'/messages',{text:'明天 18:00 前准备演示',eventId:randomUUID()})).plans[0];
  await send(path+'/tasks',{id:task.id,version:task.version,title:task.title,progress:'done',requestId:randomUUID()});
  await restart();
  const result=await send(path+'/actions',{proposalId:plan.id,version:plan.version,eventId:randomUUID(),action:'confirm'});
  expect(result.status).toBe('invalid');
  expect(result.calendar.events).toHaveLength(0);
  expect((await send(path+'/messages',message)).tasks).toEqual([expect.objectContaining({progress:'done'})]);
});

test('ISO-01 / CAL-05: normal mode is a singleton, declines test controls and preserves parallel appointments',async()=>{
  const {send,restart,list}=fixture();
  const example=await send('',{scenario:'CAL-01'});
  await restart(false);
  const users=await list();
  expect(users).toHaveLength(1);
  const path='/'+users[0].id;
  for (const p of ['',path+'/reset',path+'/faults']) await send(p,{},'POST',403);
  await send(path+'/clock',{change:3},'PATCH',403);
  const at=(time:string)=>'2099-12-18T'+time+':00+08:00';
  const events=path+'/calendar/events';
  const trip=await send(events,{requestId:'train',action:'save',title:'动车',start:at('14:00'),end:at('17:00'),parallel:true});
  expect(trip.calendar.events[0]).toMatchObject({locked:true,parallel:true});
  const req={requestId:'reading',action:'save',title:'阅读',start:at('15:00'),end:at('16:00'),newTask:'学习'};
  const overlap=await send(events,req);
  expect(overlap.messages).toHaveLength(1);
  const answer=await send(path+'/overlap',{runId:overlap.messages[0].runId,choice:'keep'});
  expect(answer.messages[0].resolved).toBe(true);
  const event=answer.calendar.events[1];
  const move={requestId:'move',id:event.id,version:event.version,day:'2099-12-19',startMinute:630};
  const moved=await send(path+'/calendar/move',move);
  expect(moved.calendar.events[1]).toMatchObject({id:event.id,start:'2099-12-19T10:30:00.000+08:00',locked:true,version:2});
  await restart();
  expect((await list()).map(i=>i.id)).toEqual([example.id]);
  await send('/'+example.id+'/reset',{});
  await restart(false);
  expect((await list()).map(i=>i.id)).toEqual([users[0].id]);
  await send(events,req);
  const saved=await send(path+'/calendar/move',move);
  expect(saved.messages).toEqual(answer.messages);
  expect(saved.tasks).toEqual(answer.tasks);
  expect(saved.calendar).toEqual(moved.calendar);
});

test('REC-05: simulated clock and delivery survive restart, coalesce overdue dates, and do not duplicate',async()=>{
  const {send,restart}=fixture();
  const path='/'+(await send('',{scenario:'CAL-01'})).id;
  await send(path+'/review',{time:'22:00'},'PATCH');
  await restart();
  const due=await send(path+'/clock',{change:'2026-12-18T09:00:00+08:00'},'PATCH');
  expect(due.messages.filter(m=>m.kind==='review')).toEqual([expect.objectContaining({text:expect.stringContaining('12-17')})]);
  await restart();
  expect((await send(path)).messages).toEqual(due.messages);
  expect((await send(path)).now).toBe(due.now);
});

const at=(time:string)=>'2026-12-15T'+time+':00+08:00';
async function day() {
  const f=fixture();
  const path='/'+(await f.send('',{})).id;
  const post=(suffix:string,payload:object)=>f.send(path+suffix,payload);
  const say=(text:string)=>post('/messages',{text,eventId:randomUUID()});
  const advance=(change:string)=>f.send(path+'/clock',{change},'PATCH');
  const decide=(id:string,action='confirm',eventId=randomUUID())=>post('/adjustments',{eventId,id,action});
  const add=(title:string,a:string,b:string,extra:object={})=>post('/calendar/events',{
    requestId:randomUUID(),action:'save',title,start:at(a),end:at(b),...extra,
  });
  await advance(at('09:00'));
  await f.send(path+'/preferences',{quietHours:{start:'23:00',end:'08:30'},dailyCapMinutes:210,
    slotMaxMinutes:75,bufferMinutes:15,notes:[]},'PATCH');
  return {...f,post,say,advance,decide,add,path};
}

test('DAY-02, REVIEW-01/02, PLAN-01: whole day, consent, independent task progress and receipt recovery',async()=>{
  const {send,restart,path,post,say,advance,decide,add}=await day();
  for (const [title,start,end] of [['接口联调','14:30','15:15'],['整理脚本','15:30','16:00'],['模拟面试','16:15','16:45'],['晚间阅读','20:30','21:00']]) {
    await add(title,start,end,{locked:false,newTask:title});
  }
  await send(path+'/review',{time:'22:00'},'PATCH');
  const before=await advance(at('15:30'));
  const clarify=await say('联调还需要半小时');
  expect(clarify.adjustments).toHaveLength(0);
  const proposed=await say('整体顺延 30 分钟');
  expect(proposed.calendar).toEqual(before.calendar);
  const plan=proposed.adjustments[0];
  expect(plan,proposed.messages.at(-1)?.text).toBeDefined();
  expect(plan.items.map(i=>[i.start.slice(11,16),i.end.slice(11,16)])).toEqual([
    ['14:30','15:45'],['16:00','16:30'],['16:45','17:15']]);
  await post('/faults',{kind:'lost-read'});
  const applied=await decide(plan.id);
  expect(applied.adjustments[0].status).toBe('unresolved');
  await restart();
  const checked=await decide(plan.id,'verify');
  expect(checked.messages.at(-1)).toMatchObject({verified:3,writes:0});
  expect(checked.calendar).toEqual(applied.calendar);
  expect(checked.calendar.events).toContainEqual(before.calendar.events[3]);
  for (const i of plan.items) expect(checked.calendar.events).toContainEqual(expect.objectContaining({id:i.id,start:i.start,end:i.end}));
  expect((await decide(plan.id)).calendar).toEqual(applied.calendar);
  const evening=await advance(at('22:00'));
  expect(evening.messages.at(-1)?.text).toMatch(/45 分钟.*75 分钟/);
  const corrected=await say('联调实际花了 60 分钟，正常流程通了，异常处理还要半小时。脚本写完了，模拟面试是线下做的，也完成了。');
  expect(corrected.tasks[0]).toMatchObject({progress:'partial',actualMinutes:60,remainingMinutes:30});
  expect(corrected.tasks.slice(1).map(t=>t.progress)).toEqual(['done','done','unknown']);
  const next=corrected.adjustments[1];
  expect(next.items).toHaveLength(1);
  expect(next.items[0].title).toContain('异常处理');
  expect(next.items[0]).toMatchObject({taskId:corrected.tasks[0].id,start:'2026-12-16T09:30:00.000+08:00',end:'2026-12-16T10:00:00.000+08:00'});
  expect(corrected.calendar).toEqual(checked.calendar);
  const done=await decide(next.id);
  expect(done.messages.at(-1)).toMatchObject({writes:1,verified:1});
  expect(done.calendar.events.filter(e=>e.taskId===corrected.tasks[0].id)).toHaveLength(2);
  await restart();
  const restored=await send(path);
  expect(restored.messages).toEqual(done.messages);
  expect(restored.tasks).toEqual(done.tasks);
  expect(restored.calendar).toEqual(done.calendar);
});

test('CAL-06 / CAL-07: explicit parallel approval, conflict assistance and a late stale confirmation',async()=>{
  const {add,say,decide,post}=await day();
  const trip=await add('动车','14:00','17:00',{parallel:true});
  const offered=await say('把学习安排在动车上，30 分钟');
  const parallel=offered.adjustments[0];
  expect(parallel,offered.messages.at(-1)?.text).toBeDefined();
  expect(offered.calendar).toEqual(trip.calendar);
  const result=await decide(parallel.id);
  expect(result.calendar.events).toContainEqual(trip.calendar.events[0]);
  expect(result.calendar.events).toHaveLength(2);
  const study=await add('整理脚本','10:00','10:30',{newTask:'整理脚本',locked:false});
  const script=study.calendar.events.at(-1)!;
  const meeting=await add('会议','10:00','10:45');
  const proposal=await post('/overlap',{runId:meeting.messages.at(-1)!.runId,choice:'adjust'});
  const adjustment=proposal.adjustments[1];
  expect(adjustment,proposal.messages.at(-1)?.text).toBeDefined();
  expect(proposal.calendar).toEqual(meeting.calendar);
  expect((await decide(adjustment.id,'reject')).calendar).toEqual(meeting.calendar);
  const moved=await say('把整理脚本改到明天 15:00');
  const locked=await post('/calendar/events',{id:script.id,version:script.version,action:'save',locked:true,requestId:randomUUID()});
  const stale=await decide(moved.adjustments.at(-1)!.id);
  expect(stale.messages.at(-1)?.outcome).toBe('stale');
  expect(stale.calendar).toEqual(locked.calendar);
});

test('CAL-02: a custom move preserves task identity across days and a locked event is not rescheduled',async()=>{
  const {say,decide,add}=await day();
  const initial=await add('整理脚本','10:00','10:30',{locked:false,newTask:'整理脚本'});
  const change=await say('把整理脚本改到明天 15:00');
  expect(change.calendar).toEqual(initial.calendar);
  const result=await decide(change.adjustments[0].id);
  const prior=initial.calendar.events[0];
  expect(result.calendar.events).toEqual([expect.objectContaining({id:prior.id,taskId:prior.taskId,
    start:'2026-12-16T15:00:00.000+08:00',end:'2026-12-16T15:30:00.000+08:00'})]);
  const locked=await add('周会','15:30','16:00');
  const denied=await say('把周会改到明天 16:00');
  expect(denied.messages.at(-1)?.text).toContain('已锁定');
  expect(denied.calendar).toEqual(locked.calendar);
});

test('PLAN-03: completion overrides a pending continuation and late approval',async()=>{
  const {add,advance,say,decide}=await day();
  await add('接口联调','09:30','10:00',{newTask:'接口联调'});
  await advance(at('21:30'));
  const plan=await say('联调实际花了20分钟，剩余30分钟');
  const done=await say('刚刚已经做完了');
  expect(done.tasks[0].progress).toBe('done');
  expect(done.adjustments[0].status).toBe('invalid');
  expect((await decide(plan.adjustments[0].id)).calendar).toEqual(plan.calendar);
});

test('CAL-06: parallel permits compatible audio during walking but not an unsafe reading suggestion',async()=>{
  const {say,add}=await day();
  await add('散步','20:30','21:00',{parallel:true});
  expect((await say('散步时阅读 30 分钟')).adjustments).toHaveLength(0);
  expect((await say('散步时听播客半小时')).adjustments[0].items[0].title).toBe('听播客');
});
