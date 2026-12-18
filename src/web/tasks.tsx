import {useState} from 'react';
import {CalendarPlus, CheckCircle2, Circle, ListChecks, Plus} from 'lucide-react';
import type {LocalTask} from '../core/console-contracts.ts';
import {dateOf, hm, short} from './api.ts';
import {EventEditor, TaskEditor, editDraft, progressLabels, type Draft, type EditorProps} from './editors.tsx';

export function Tasks(props:EditorProps) {
  const {state,busy}=props;
  const [editing,edit]=useState<LocalTask|'create'>();
  const [draft,setDraft]=useState<Draft>();
  const [pendingOnly,toggle]=useState(false);
  const tasks = state.tasks.filter(t=>!pendingOnly||t.pending);
  return <section className="column task-board" aria-label="任务列表">
    <div className="row toolbar">
      <h2>我的任务</h2>
      <div className="seg push">
        <button className={pendingOnly?'':'active'} onClick={()=>toggle(false)}>全部 {state.tasks.length}</button>
        <button className={pendingOnly?'active':''} onClick={()=>toggle(true)}>待排期 {state.tasks.filter(t=>t.pending).length}</button>
      </div>
      <button className="primary" disabled={busy} aria-label="新建任务" onClick={()=>edit('create')}><Plus/>任务</button>
    </div>
    <div className="scroll">
      {!tasks.length && <div className="blank"><ListChecks size={32}/><h2>{pendingOnly?'没有待排期任务':'先记下一件事'}</h2>
        {!pendingOnly && <p>创建任务后，可以随时关联目标、记录进度或安排时间。</p>}</div>}
      {tasks.map(task=>{
        const events = state.calendar.events.filter(e=>e.taskId===task.id).sort((a,b)=>a.start.localeCompare(b.start));
        const done = task.progress==='done';
        return <article key={task.id} className="task-item">
          <div className="row">
            <button className="task-title" onClick={()=>edit(task)} title="编辑任务">
              {done?<CheckCircle2 size={16}/>:<Circle size={16}/>}<b className="cut">{task.title}</b>
            </button>
            <button className="flat" onClick={()=>edit(task)}>编辑</button>
            {!done && <button className="outline" disabled={busy} onClick={()=>setDraft({
              task,date:dateOf(state.now),start:'10:00',end:'11:00',
            })}><CalendarPlus/>排期</button>}
          </div>
          <div className="details">
            {task.goal && <p>{task.goal}</p>}
            <div className="row wrap">
              {task.pending && <span className="pending-tag">待排期</span>}{progressLabels[task.progress]}
              {task.actualMinutes!==undefined && <span>实际 {task.actualMinutes} 分钟</span>}
              {task.remainingMinutes!==undefined && <span>剩余 {task.remainingMinutes} 分钟</span>}
            </div>
            {!!events.length && <div className="row wrap task-events">{events.map(event=>
              <button key={event.id} title={event.title} onClick={()=>setDraft(editDraft(event))}>
                {short(event.start)}{'\u3000'}{hm(event.start)}–{hm(event.end)}
              </button>)}</div>}
          </div>
        </article>;
      })}
    </div>
    {editing && <TaskEditor {...props} task={editing==='create'?undefined:editing} close={()=>edit(undefined)}/>}
    {draft && <EventEditor {...props} initial={draft} close={()=>setDraft(undefined)}/>}
  </section>;
}
