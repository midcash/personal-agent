import {nowInDefaultZone} from '../src/core/calendar-time.ts';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {expect, test} from 'vitest';
import {at, day, fixture} from './console-fixture.ts';

async function move() {
  const env=await day();
  const before=await env.add('整理脚本','10:00','10:30',{newTask:'整理脚本',locked:false});
  const offered=await env.say('把整理脚本改到明天 15:00');
  return {...env, before, id:offered.adjustments[0].id};
}

test('C-01: chat cancellation survives restart and an old approval cannot execute',async()=>{
  const {say,id,before,restart,decide}=await move();
  const cancelled=await say('取消');
  expect(cancelled.adjustments[0].status).toBe('rejected');
  await restart();
  expect((await decide(id)).calendar).toEqual(before.calendar);
});

test.each(['rename','delete','relink'])('C-02: recover exact historical revision after %s without undoing user edits',async kind=>{
  const {post,id,restart,decide,say}=await move();
  await post('/faults',{kind:'lost-read'});
  const unknown=await decide(id);
  expect(unknown.adjustments[0].status).toBe('unresolved');
  const event=unknown.calendar.events[0];
  const edited=await post('/calendar/events',{requestId:randomUUID(),id:event.id,version:event.version,
    ...kind==='delete'?{action:'delete'}:{action:'save',...kind==='rename'?{title:'改名'}:{newTask:'新工作'}}});
  await restart();
  const check=await decide(id,'verify');
  expect(check.adjustments[0].status).toBe('done');
  expect(check.messages.at(-1)).toMatchObject({writes:0,verified:1});
  expect(check.messages.at(-1)?.text).toMatch(/后续|后来|之后/);
  expect(check.calendar).toEqual(edited.calendar);
  expect((await say('有空整理书架')).tasks.at(-1)?.title).toBe('整理书架');
});

test('C-02: only an explicit manual close releases an unverifiable adjustment, never marks it done',async()=>{
  const {post,id,restart,decide,say,path,dataDir}=await move();
  await post('/faults',{kind:'lost-read'});
  const unknown=await decide(id);
  const db=new DatabaseSync(join(dataDir,'development',path.slice(1),'calendar.sqlite'));
  try {
    db.exec("UPDATE events SET payload=json_set(payload,'$.title','unverifiable') WHERE version=2");
  } finally {db.close();}
  await restart();
  expect((await decide(id,'verify')).adjustments[0].status).toBe('unresolved');
  const closed=await decide(id,'close');
  expect(closed.adjustments[0].status).toBe('closed');
  expect(closed.messages.at(-1)).toMatchObject({writes:0,verified:0});
  expect((await decide(id)).calendar.events).toHaveLength(unknown.calendar.events.length);
  expect((await say('有空整理书架')).tasks.at(-1)?.title).toBe('整理书架');
});

test.each(['联调完成了','联调实际60分钟，边界测试还要半小时','把接口联调改到明天 15:00'])(
  'C-03: journal failure after committing %s can be replayed exactly once',async text=>{
    const {path,add,send,restart,dataDir,post,advance}=await day();
    await add('接口联调','10:00','10:30',{newTask:'接口联调',locked:false});
    if (!text.startsWith('把')) await advance(at('21:00'));
    const db=new DatabaseSync(join(dataDir,'development',path.slice(1),'conversation.sqlite'));
    const payload={text,eventId:randomUUID()};
    try {
      db.exec("CREATE TRIGGER cut BEFORE INSERT ON exchanges BEGIN SELECT RAISE(ABORT,'crash'); END");
      await send(path+'/messages',payload,'POST',500);
      db.exec('DROP TRIGGER cut');
    } finally {db.close();}
    const interrupted=await send(path);
    await restart();
    const result=await post('/messages',payload);
    expect(result.tasks).toEqual(interrupted.tasks);
    expect(result.adjustments).toEqual(interrupted.adjustments);
    expect(result.messages.map(m=>m.user)).toEqual([text]);
    expect(result.messages[0].adjustment).toBe(result.adjustments.at(-1)?.id);
    expect((await post('/messages',payload)).messages).toEqual(result.messages);
  });

test('C-04: follow-up is bound to the reported task beyond the exact buffer boundary',async()=>{
  const {add,advance,say,restart}=await day();
  await add('接口联调','14:30','15:15',{newTask:'接口联调',locked:false});
  await add('整理脚本','15:30','16:00',{newTask:'整理脚本',locked:false});
  await advance(at('15:30'));
  await say('联调还需要半小时');
  await restart();
  await advance('2026-12-15T15:30:00.001+08:00');
  const offered=await say('整体顺延 30 分钟');
  expect(offered.adjustments[0].items.map(i=>i.title)).toEqual(['接口联调','整理脚本']);
});

test('C-06: a follow-up retains the first remaining task across restart',async()=>{
  const {add,advance,say,restart}=await day();
  await add('接口联调','10:00','10:30',{newTask:'接口联调'});
  await add('整理脚本','11:00','11:30',{newTask:'整理脚本'});
  await advance(at('22:00'));
  const first=await say('联调实际 60 分钟，异常处理还要半小时。脚本没开始');
  expect(first.messages.at(-1)?.text).toContain('还需要多少时间');
  await restart();
  const result=await say('脚本剩余 30 分钟');
  expect(result.adjustments[0].items.map(i=>i.taskId)).toEqual(first.tasks.map(t=>t.id));
});

async function reviewAtTen() {
  const env=await day();
  await env.add('接口联调','10:00','10:30',{newTask:'接口联调'});
  await env.add('整理脚本','11:00','11:30',{newTask:'整理脚本'});
  await env.send(env.path+'/review',{time:'22:00'},'PATCH');
  await env.advance(at('22:00'));
  return env;
}

test('REVIEW-02: a review follow-up answered after midnight keeps its task and continues on the reviewed next day',async()=>{
  const {advance,say}=await reviewAtTen();
  const first=await say('联调实际 60 分钟，异常处理还要半小时。脚本没开始');
  expect(first.messages.at(-1)?.text).toContain('还需要多少时间');
  await advance('2026-12-16T00:10:00+08:00');
  const items=(await say('还要 30 分钟')).adjustments.at(-1)?.items ?? [];
  expect(items.map(i=>i.taskId).sort()).toEqual(first.tasks.map(t=>t.id).sort());
  expect(items.every(i=>i.start.startsWith('2026-12-16'))).toBe(true);
});

test('PLAN-01: progress reported after midnight for an evening review continues on the reviewed next day',async()=>{
  const {advance,say}=await reviewAtTen();
  await advance('2026-12-16T00:10:00+08:00');
  const result=await say('联调实际 60 分钟，异常处理还要半小时。脚本完成了');
  expect(result.adjustments.at(-1)?.items).toEqual([expect.objectContaining({
    title:'接口联调 · 异常处理', start:expect.stringMatching(/^2026-12-16T/),
  })]);
});

test.each(['周五 18:00 前完成分布式并行计算作业','明天 18:00 前把旧数据迁移到新库'])('C-09: %s goes to planning',async text=>{
  const {say}=await day();
  expect((await say(text)).status).toBe('offered');
});
test('C-09: a date clarification does not edit the calendar',async()=>{
  const {say}=await day();
  expect((await say('帮我安排演示')).messages.at(-1)?.outcome).toBe('clarify');
  expect((await say('改到周五 18:00')).status).toBe('offered');
});

test('C-13: relinking a lost initial receipt cannot verify its old task',async()=>{
  const {send}=fixture();
  const s=await send('',{scenario:'CAL-01'});
  const path='/'+s.id;
  await send(path+'/faults',{kind:'lost-read'});
  const created=await send(path+'/actions',{proposalId:s.plans[0].id,version:1,action:'confirm',eventId:randomUUID()});
  const event=created.calendar.study[0];
  await send(path+'/calendar/events',{id:event.id,version:event.version,action:'save',requestId:randomUUID(),newTask:'不同任务'});
  const check=await send(path+'/messages',{text:'查看排期',eventId:randomUUID()});
  expect(check.status).toBe('unresolved');
  expect(check.messages.at(-1)).toMatchObject({writes:0,verified:0});
});

test('C-14: a changed soft preference blocks approval even after restart',async()=>{
  const {send,restart}=fixture();
  const s=await send('',{scenario:'CAL-01'});
  const path='/'+s.id;
  const {quietHours,dailyCapMinutes,bufferMinutes}=s.preferences;
  await send(path+'/preferences',{quietHours,dailyCapMinutes,bufferMinutes,notes:['喜欢先整理术语']},'PATCH');
  await restart();
  const result=await send(path+'/actions',{eventId:randomUUID(),proposalId:s.plans[0].id,version:1,action:'confirm'});
  expect(result.calendar.study).toEqual([]);
  expect(result.plans[0].status).toBe('invalid');
});

test('C-15: reject manual create without an idempotency key',async()=>{
  const {send,path}=await day();
  await send(path+'/calendar/events',{title:'重复会议',start:at('10:00'),end:at('11:00')},'POST',400);
  expect((await send(path)).calendar.events).toHaveLength(0);
});

test('C-23: dismissing an overlap in chat leaves a separate move proposal alone',async()=>{
  const {add,say}=await day();
  await add('临时会议','10:00','10:30');
  await add('学习','10:00','10:30',{locked:false,newTask:'学习'});
  await add('脚本','15:00','15:30',{locked:false,newTask:'脚本'});
  const offered=await say('把脚本改到明天 15:00');
  const after=await say('暂时不用');
  expect(after.messages.find(m=>m.kind==='overlap')?.resolved).toBe(true);
  expect(after.adjustments).toEqual(offered.adjustments);
});
test('C-23: accepting overlap assistance in chat creates a suggestion, never writes',async()=>{
  const {add,say}=await day();
  await add('学习','10:00','10:30',{locked:false,newTask:'学习'});
  const before=await add('临时会议','10:00','10:30');
  const result=await say('帮我调整');
  expect(result.messages[0].resolved).toBe(true);
  expect(result.calendar).toEqual(before.calendar);
  expect(result.adjustments[0].status).toBe('offered');
});

test('C-03: a crash after task commit but before proposal commit reuses the original versioned request',async()=>{
  const {add,dataDir,restart,path,send,post,advance}=await day();
  await add('接口联调','10:00','10:30',{newTask:'接口联调'});
  await advance(at('22:00'));
  const db=new DatabaseSync(join(dataDir,'development',path.slice(1),'control-plane.sqlite'));
  const payload={text:'联调实际 60 分钟，边界测试还要半小时',eventId:randomUUID()};
  try {
    db.exec("CREATE TRIGGER cut BEFORE UPDATE ON schema_meta WHEN OLD.key LIKE 'console:turn:%' BEGIN SELECT RAISE(ABORT,'crash'); END");
    await send(path+'/messages',payload,'POST',500);
    db.exec('DROP TRIGGER cut');
  } finally {db.close();}
  const interrupted=await send(path);
  expect(interrupted.tasks[0].version).toBe(2);
  expect(interrupted.adjustments).toHaveLength(0);
  await restart();
  const result=await post('/messages',payload);
  expect(result.tasks).toEqual(interrupted.tasks);
  expect(result.adjustments).toHaveLength(1);
  expect(result.messages[0].adjustment).toBe(result.adjustments[0].id);
  expect((await post('/messages',payload)).messages).toEqual(result.messages);
});

test('C-16: polling notifies a long-lived client when its last scheduled interval expires',async()=>{
  const {list,restart,send}=fixture();
  await restart(false);
  const path='/'+(await list())[0].id;
  let start=Date.now();
  // Avoid straddling local midnight in this same-day calendar fixture.
  if (nowInDefaultZone(start).slice(0,10)!==nowInDefaultZone(start+2_000).slice(0,10)) {
    await new Promise(resolve=>setTimeout(resolve,2100));
    start=Date.now();
  }
  const s=await send(path+'/calendar/events',{requestId:randomUUID(),title:'限时任务',newTask:'限时任务',
    start:nowInDefaultZone(start),end:nowInDefaultZone(start+2_000)});
  expect(s.tasks[0].pending).toBe(false);
  await new Promise(resolve=>setTimeout(resolve,2050));
  const status=await send<{revision:number}>(path+'/updates');
  expect(status.revision).toBeGreaterThan(s.revision);
  expect((await send(path)).tasks[0].pending).toBe(true);
});

test('C-17: normal clock wakes an idle console before any request and delivers once across service restarts',async()=>{
  const {dataDir,list,restart,send}=fixture();
  await restart(false);
  const id=(await list())[0].id;
  const path='/'+id;
  const due=Math.ceil((Date.now()+5000)/60_000)*60_000;
  const time=nowInDefaultZone(due).slice(11,16);
  const armed=await send(path+'/review',{time},'PATCH');
  expect(armed.messages).toHaveLength(0);
  await restart(false);
  // Only inspect the independent SQLite journal. No HTTP traffic or manual tick while waiting.
  const db=new DatabaseSync(join(dataDir,'personal',id,'conversation.sqlite'),{readOnly:true});
  try {
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,due-Date.now())));
    const count=()=>db.prepare("SELECT id FROM exchanges WHERE json_extract(message,'$.kind')='review'").all().length;
    await expect.poll(count,{timeout:6000,interval:150}).toBe(1);
  } finally {db.close();}
  const result=await send(path);
  expect(result.messages).toHaveLength(1);
  expect(Date.parse(result.messages[0].at!)).toBeGreaterThanOrEqual(due);
  await restart(false);
  expect((await send(path)).messages).toEqual(result.messages);
},85_000);
