import {useEffect, useRef, useState, type FormEvent, type ReactNode} from 'react';
import {History, Lock, Trash2, X} from 'lucide-react';
import type {CalendarChange, LocalEvent, LocalTask, SessionState, TaskChange} from '../core/console-contracts.ts';
import {dateOf, hm, request, short, type Mutate} from './api.ts';

export type EditorProps = {state:SessionState; busy:boolean; mutate:Mutate};
export type Draft = {date:string; start:string; end:string; task?:LocalTask; event?:LocalEvent};
export const editDraft = (event:LocalEvent):Draft=>
  ({date:dateOf(event.start), start:hm(event.start), end:hm(event.end), event});
export const progressLabels = {'unknown':'待确认','not-started':'未开始',partial:'部分完成',done:'已完成'};

function Modal({title,close,children}:{title:string; close:()=>void; children:ReactNode}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(()=>{ref.current?.showModal()},[]);
  return <dialog ref={ref} onCancel={close} aria-label={title}>
    <header className="row between"><h2>{title}</h2>
      <button type="button" className="icon" aria-label="关闭" onClick={close}><X/></button></header>
    {children}
  </dialog>;
}

// Retain the request ID when submitting an unchanged draft after a lost response.
function useSave(mutate:Mutate) {
  const [error,setError] = useState('');
  const prior = useRef({key:'',requestId:''});
  async function save(route:string, data:Omit<CalendarChange,'requestId'> | Omit<TaskChange,'requestId'>) {
    const key = JSON.stringify(data);
    if (prior.current.key!==key) prior.current={key,requestId:crypto.randomUUID()};
    setError('');
    return mutate(route,{...data,requestId:prior.current.requestId},'POST',setError);
  }
  return {error,setError,save};
}

function HistoryList({state,event}: {state:SessionState; event:LocalEvent}) {
  const [rows,setRows] = useState<LocalEvent[]>();
  const [error,setError] = useState(false);
  async function load() {
    setError(false);
    try {
      const path = '/sessions/'+state.id+'/calendar/events/'+encodeURIComponent(event.id)+'/history';
      const history = await request<LocalEvent[]>(path);
      setRows(history.sort((a,b)=>b.version-a.version));
    } catch { setError(true); }
  }
  return <details className="event-history" onToggle={e=>{if (e.currentTarget.open && !rows) void load()}}>
    <summary><History size={14}/>修改历史 · {event.source==='user'?'手动创建':'Agent 创建'} · v{event.version}</summary>
    {error?'无法读取历史，请重试':!rows?'读取中…':rows.map(item=><div key={item.version}>
      <b>v{item.version}{'\u3000'}{item.title} {item.deleted?'（已删除）':''}</b>
      <div>{dateOf(item.start)} {hm(item.start)} – {hm(item.end)} · {item.locked?'锁定':'可移动'}{item.parallel?' · 允许并行':''}</div>
      <small>{item.taskId?(state.tasks.find(t=>t.id===item.taskId)?.title ?? '已关联'):'普通日程'} · 更新于 {short(item.updatedAt)} {hm(item.updatedAt)}</small>
    </div>)}
  </details>;
}

export function EventEditor({state,mutate,busy,initial,close}:EditorProps & {
  initial:Draft; close:(start?:string)=>void;
}) {
  const {event,task} = initial;
  const {error,setError,save} = useSave(mutate);
  const [link,setLink] = useState(event?.taskId ?? task?.id ?? '');
  const [title,setTitle] = useState(event?.title ?? task?.title ?? '');
  const [remove,setRemove] = useState(false);
  const target = {id:event?.id,version:event?.version};
  async function submit(ev:FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    const fields = new FormData(ev.currentTarget);
    const stamp = (key:string) => fields.get('day')+'T'+fields.get(key)+':00+08:00';
    if (stamp('start')>=stamp('end')) return setError('结束时间必须晚于开始时间');
    if (!title.trim()) return setError('请填写日程名称');
    const result = await save('/calendar/events',{
      ...target,action:'save',title:title.trim(),start:stamp('start'),end:stamp('end'),
      locked:fields.has('locked'),parallel:fields.has('parallel'),
      ...(link==='new'?{newTask:String(fields.get('newTask')).trim()||title.trim()}:{taskId:link||null}),
    });
    if (result) close(stamp('start'));
  }
  async function discard() {
    if (await save('/calendar/events',{...target,action:'delete'})) close();
  }
  return <Modal title={event?'编辑日程':'添加日程'} close={()=>close()}>
    <form onSubmit={submit}>
      <label>日程名称<input className="field" name="title" required maxLength={100} placeholder="例如，前往上海的动车"
        value={title} onChange={e=>setTitle(e.target.value)}/></label>
      <label>日期<input type="date" name="day" required min="1900-01-01" max="2199-12-31" defaultValue={initial.date}/></label>
      <div className="row wrap"><label>开始<input type="time" required name="start" defaultValue={initial.start}/></label>
        <label>结束<input type="time" required name="end" defaultValue={initial.end}/></label></div>
      <label>关联任务<select name="task" value={link} onChange={e=>setLink(e.target.value)}>
        <option value="">普通日程 · 仅占用时间</option>
        <option value="new">创建新任务</option>
        {state.tasks.map(t=><option key={t.id} value={t.id}>{t.title}{t.goal?' · '+t.goal:''}</option>)}
      </select></label>
      {link==='new' && <label>任务名称<input className="field" name="newTask" maxLength={100} placeholder={title || '默认使用日程名称'}/></label>}
      <div className="event-options">
        <label><input type="checkbox" name="locked" defaultChecked={event?.locked ?? true}/>
          <span><Lock size={13}/>锁定日程</span><small>不允许 Agent 修改</small></label>
        <label><input type="checkbox" name="parallel" defaultChecked={event?.parallel ?? false}/>
          <span>允许并行</span><small>可建议同时安排其他活动</small></label>
      </div>
      {event && <HistoryList state={state} event={event}/>}
      {error && <p role="alert" className="warn">{error}</p>}
      {remove?<><p className="note">删除后释放这个时段，保留关联任务。可在日历底部的“已删除”中恢复。</p>
        <footer><button type="button" className="action outline" onClick={()=>setRemove(false)}>保留日程</button>
          <button type="button" className="action outline warn" disabled={busy} onClick={discard}>确认删除</button></footer></>:
        <footer>
          {event && <button type="button" className="warn" disabled={busy} onClick={()=>setRemove(true)}><Trash2/>删除</button>}
          <button type="button" className="action outline push" onClick={()=>close()}>取消</button>
          <button disabled={busy} className="action primary">{event?'保存修改':'添加日程'}</button>
        </footer>}
    </form>
  </Modal>;
}

export function Trash({state,busy,mutate,close}:EditorProps & {close:(start?:string)=>void}) {
  const {save,error} = useSave(mutate);
  async function restore({id,version,start}:LocalEvent) {
    if (await save('/calendar/events',{action:'restore',id,version})) close(start);
  }
  return <Modal title="已删除的日程" close={()=>close()}>
    <p className="note">恢复后将重新检查与现有日程的时间重叠。</p>
    {state.calendar.deleted.map(event=><div key={event.id} className="row trash-item">
      <div className="column"><b className="cut">{event.title}</b>
        <small>{dateOf(event.start)}{'\u3000'}{hm(event.start)} – {hm(event.end)}</small></div>
      <button className="action outline push" disabled={busy} onClick={()=>restore(event)}>恢复</button>
    </div>)}
    {error && <p role="alert" className="warn">{error}</p>}
  </Modal>;
}

export function TaskEditor({state,busy,mutate,task,close}:EditorProps & {task?:LocalTask;close:()=>void}) {
  const {save,error} = useSave(mutate);
  const [progress,setProgress] = useState<LocalTask['progress']>(task?.progress ?? 'unknown');
  const goals = new Set([...state.tasks.map(t=>t.goal),...state.plans.map(p=>p.goal.goal)].filter(Boolean));
  async function submit(ev:FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    const form = new FormData(ev.currentTarget);
    const n = (key:string)=>form.get(key)?Number(form.get(key)):null;
    const result = await save('/tasks',{id:task?.id,version:task?.version,title:String(form.get('title')).trim(),
      goal:String(form.get('goal')).trim()||null, progress,
      actualMinutes:n('actualMinutes'),remainingMinutes:progress==='done'?0:n('remainingMinutes')});
    if (result) close();
  }
  return <Modal title={task?'编辑任务':'新建任务'} close={close}>
    <form onSubmit={submit}>
      <label>任务名称<input className="field" name="title" maxLength={100} required placeholder="例如，研究 MCP 协议" defaultValue={task?.title}/></label>
      <label>所属目标<input list="goals" className="field" name="goal" maxLength={100} placeholder="可选，选择或输入目标" defaultValue={task?.goal}/></label>
      <datalist id="goals">{Array.from(goals).map(goal=><option key={goal} value={goal}/>)}</datalist>
      <label>任务进度<select name="progress" value={progress} onChange={e=>setProgress(e.target.value as LocalTask['progress'])}>
        {Object.entries(progressLabels).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select></label>
      <div className="row wrap">
        <label>实际投入（分钟）<input className="field" type="number" min={0} name="actualMinutes" defaultValue={task?.actualMinutes} placeholder="未记录"/></label>
        <label>剩余工作（分钟）<input className="field" type="number" min={0} name="remainingMinutes" key={String(progress==='done')} disabled={progress==='done'}
          defaultValue={progress==='done'?0:task?.progress==='done'?undefined:task?.remainingMinutes} placeholder="未记录"/></label>
      </div>
      <p className="note">{task?'修改进度不会移动或删除已有日程。':'可以先保存任务，之后再安排时间。'}</p>
      {error && <p role="alert" className="warn">{error}</p>}
      <footer><button type="button" className="action outline" onClick={close}>取消</button>
        <button className="action primary" disabled={busy}>保存任务</button></footer>
    </form>
  </Modal>;
}
