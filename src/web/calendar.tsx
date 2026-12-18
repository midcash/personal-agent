import {useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type RefObject} from 'react';
import {ChevronLeft, ChevronRight, Lock, Plus, Trash2, X} from 'lucide-react';
import type {LocalEvent, SessionState} from '../core/console-contracts.ts';
import {request, dateOf, hm, short, weekday, previewId, type Mutate} from './api.ts';
import {EventEditor, Trash, editDraft, type Draft} from './editors.tsx';

const labels = {blue:'Agent 安排',green:'待确认',grey:'手动添加',red:'冲突',yellow:'未决',suggestion:'待调整'};
type Color = keyof typeof labels;
type Block = {id:string; title:string; start:string; end:string; color:Color; event?:LocalEvent};
export type Focus = {start: string; title?: string; preview?: string};
export type PaneProps = {state: SessionState; mutate: Mutate; busy: boolean; focus: Focus | null};
const minutes = (iso: string) => Number(iso.slice(11,13))*60 + Number(iso.slice(14,16));

function blocks(state: SessionState): Block[] {
  const pending = state.plans.flatMap(p => p.slots.filter(t => t.status === 'pending'));
  const items: Block[] = state.calendar.events.map(event=>({
    ...event,event,color:event.source==='user'?'grey':pending.some(t=>t.start===event.start && t.title===event.title)?'yellow':'blue',
  }));
  for (const plan of state.plans) {
    plan.slots.forEach((t,i) => {
      if (plan.status === 'offered' || (t.status === 'pending' && !items.some(e =>
        e.color === 'yellow' && e.start === t.start && e.title === t.title))) {
        items.push({...t, id: plan.id+i, color: t.status === 'pending' ? 'yellow' : t.conflict ? 'red' : 'green'});
      }
    });
  }
  // Preview a suggested move alongside the original. Only real events can be edited or dragged.
  for (const change of state.adjustments) {
    if (change.status!=='offered') continue;
    change.items.forEach((t,i)=>items.push({
      start:t.start,end:t.end,title:t.title,id:previewId(change.id,i),color:'suggestion',
    }));
  }
  return items;
}

// Partition overlaps per day, including a new meeting on top of a proposal.
function layout(items: Block[]) {
  const groups: Block[][] = [];
  let until = '';
  for (const e of items.sort((a,b) => a.start.localeCompare(b.start))) {
    if (e.start >= until) groups.push([]);
    groups.at(-1)!.push(e);
    if (e.end > until) until = e.end;
  }
  return groups.flatMap(group => {
    const lanes: string[] = [];
    return group.map(e => {
      let column = lanes.findIndex(end => end <= e.start);
      if (column < 0) column = lanes.length;
      lanes[column] = e.end;
      return {e, column};
    }).map(cell => ({...cell, width: 100 / lanes.length}));
  });
}

type Drag = {event:LocalEvent; x:number; y:number; resize:boolean};
type Preview = {day:string; start:number; end:number};
const minuteText = (m:number) => String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0');

// The preview uses grid coordinates. The server resolves and validates the actual interval.
function useDrag(mutate:Mutate,busy:boolean) {
  const drag = useRef<Drag|null>(null);
  const moved = useRef(false);
  const [preview,show] = useState<Preview|null>(null);
  function begin(e:PointerEvent<HTMLButtonElement>,event?:LocalEvent) {
    moved.current=false;
    if (!event || busy || e.button!==0 || !e.isPrimary) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current={event,x:e.clientX,y:e.clientY,resize:(e.target as HTMLElement).classList.contains('resize-handle')};
  }
  function move(e:PointerEvent<HTMLButtonElement>) {
    if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const {event,x,y,resize}=drag.current;
    if (!moved.current && Math.hypot(e.clientX-x,e.clientY-y)<5) return;
    moved.current=true;
    const column = e.currentTarget.parentElement!;
    const track = resize ? column : document.elementsFromPoint(e.clientX,e.clientY).find(t=>t.hasAttribute('data-day'));
    const day = track?.getAttribute('data-day');
    if (!day) return show(null);
    const delta = Math.round((e.clientY-y)*1440/column.getBoundingClientRect().height/5)*5;
    const start = minutes(event.start), end = minutes(event.end);
    const next = resize ? {day,start,end:end+delta} : {day,start:start+delta,end:end+delta};
    show(next.start>=0 && next.end>next.start && next.end<1440 ? next : null);
  }
  function cancel() {drag.current=null;show(null)}
  function end(e:PointerEvent<HTMLButtonElement>) {
    if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const {event,resize}=drag.current;
    cancel();
    if (!preview || (preview.day===dateOf(event.start) && preview.start===minutes(event.start) && preview.end===minutes(event.end))) return;
    const patch=resize ? {endMinute:preview.end} : {day:preview.day,startMinute:preview.start};
    void mutate('/calendar/move',{id:event.id,version:event.version,requestId:crypto.randomUUID(),...patch});
  }
  return {begin,move,end,cancel,moved,preview};
}

// The server computes the visible dates. Only the newest request may update the view.
function fetchDays(ticket: RefObject<number>, anchor: string, count: number, offset: number,
  show: (days: string[]) => void, fail: () => void) {
  const token = ++ticket.current;
  request<string[]>('/days?anchor='+anchor+'&count='+count+'&offset='+offset).then(
    days => {if (token === ticket.current) show(days)},
    () => {if (token === ticket.current) fail()});
}

export function Calendar({state,mutate,busy,focus}: PaneProps) {
  const today = dateOf(state.now);
  const [anchor,setAnchor] = useState(today);
  const [week,setWeek] = useState<string[]>([]);
  const [view,setView] = useState(()=>[3,7].find(v=>String(v)===localStorage.getItem('calendarDays')) ?? 0);
  const [selected,select] = useState('');
  const [meeting,setMeeting] = useState<Draft>();
  const [trash,setTrash] = useState(false);
  const [saved,setSaved] = useState<Focus|null>(null);
  const drag=useDrag(mutate,busy);
  const [error,setError] = useState('');
  const hours = useRef<HTMLDivElement>(null);
  const [unit,setUnit] = useState(60);
  const [auto,setAuto] = useState(7);
  const count = view || auto;
  const items = blocks(state);
  const active = items.find(e=>e.id===selected);
  const ticket = useRef(0);
  useLayoutEffect(()=>{
    const observer = new ResizeObserver(([entry])=>{
      const {width,height} = entry.contentRect;
      if (!width) return;
      setAuto(width >= 515 ? 7 : 3);
      setUnit(Math.max(52,Math.floor(height/10.5)));
    });
    observer.observe(hours.current!);
    return ()=>observer.disconnect();
  },[]);
  // Follow a new business date, then an outside focus, while rendering instead of in effects.
  const [day,setDay] = useState(today);
  if (day !== today) {
    setDay(today);
    setAnchor(today);
    select('');
  }
  const [target,setTarget] = useState<Focus | null>(null);
  if (target !== focus) {
    setTarget(focus);
    if (focus) {
      setSaved(null);
      setAnchor(dateOf(focus.start));
      select(focus.preview ?? items.find(t=>t.start===focus.start && t.title===focus.title)?.id ?? '');
    }
  }
  useEffect(()=>{
    fetchDays(ticket,anchor,count,0,days=>{setWeek(days);setError('')},()=>setError('无法加载日历'));
  },[anchor,count]);
  useEffect(()=>{
    if (!hours.current) return;
    const target=saved ?? focus;
    const pos = target && week.includes(dateOf(target.start)) ? minutes(target.start)/60-1.5 : 7.72;
    hours.current.scrollTop = Math.max(0,pos*unit);
  },[unit,week,focus,saved]);
  function move(offset: number) {
    select('');
    fetchDays(ticket,anchor,count,offset,days=>{setAnchor(days[0]);setWeek(days);setError('')},
      ()=>setError('无法加载日历'));
  }
  function add() {
    const example = items.find(e=>e.id===selected && e.color==='green') ??
      (state.development && items.find(e=>e.color==='green' && week.includes(dateOf(e.start))));
    setMeeting(example?{date:dateOf(example.start),start:hm(example.start),end:hm(example.end)}
      :{date:anchor,start:'10:00',end:'11:00'});
  }
  function close(start?:string) {
    setTrash(false);setMeeting(undefined);select('');
    if (start) {setAnchor(dateOf(start));setSaved({start})}
  }
  const name=state.development?'测试日历':'本地日历';
  return <section className="column" id="calendar" aria-label={name}
    style={{'--days':count,'--hour':unit+'px','--count':24} as CSSProperties}>
    <div className="row toolbar">
      <h2>{anchor.slice(0,4)} 年 {Number(anchor.slice(5,7))} 月</h2>
      <button className="icon" aria-label="上一页" onClick={()=>move(-count)}><ChevronLeft/></button>
      <button className="icon" aria-label="下一页" onClick={()=>move(count)}><ChevronRight/></button>
      <button className="outline" onClick={()=>{setAnchor(today); select('')}}>今天</button>
      <div className="push seg">{[3,7].map(v=><button key={v} className={count===v?'active':''} onClick={()=>setView(v)}>{v===3?'三日':'周'}</button>)}</div>
      <button onClick={add} disabled={busy} className="primary" aria-label="添加日程"><Plus/>日程</button>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="days"><span className="zone">UTC+8</span>{week.map(d=>
      <div className={'day '+(today===d?'now':'')} key={d}>{weekday(d)}<b>{Number(d.slice(8))}</b></div>)}</div>
    <div id="hours" ref={hours}><div className="sheet">
      <div className="axis">{Array.from({length:23},(_,i)=><span key={i} style={{top:unit*(i+1)}}>{String(i+1).padStart(2,'0')}:00</span>)}</div>
      {week.map(d=><div key={d} data-day={d} className={'track '+(today===d?'today':['周六','周日'].includes(weekday(d))?'weekend':'')}>
        {layout(items.filter(e=>dateOf(e.start)===d)).map(({e,column,width})=>{
          const height = (minutes(e.end)-minutes(e.start))*unit/60-4;
          const info = [e.title,short(d),hm(e.start)+' – '+hm(e.end),labels[e.color],
            e.event?.locked?'锁定':'',e.event?.parallel?'允许并行':''].filter(Boolean).join(' · ');
          const color = e.event && width<100 && e.color!=='yellow' ? 'lane-'+column%4 : e.color;
          return <button key={e.id} onClick={ev=>{
            if (ev.detail && drag.moved.current) return;
            if (e.event) setMeeting(editDraft(e.event));
            else select(e.id);
          }} title={info} aria-label={info} data-event-id={e.event?.id}
            onPointerDown={ev=>drag.begin(ev,e.event)} onPointerMove={drag.move}
            onPointerCancel={drag.cancel} onPointerUp={drag.end} onLostPointerCapture={drag.cancel}
            className={'event '+color+(selected===e.id?' selected':'')} style={{top:minutes(e.start)*unit/60+2,
              height:Math.max(16,height),width:'calc('+width+'% - 4px)',left:'calc('+column*width+'% + 2px)'}}>
            <b>{e.event?.locked && <Lock size={10}/>}{e.title}</b>{height>=35 && <time>{hm(e.start)}</time>}
            {e.event && <span className="resize-handle" title="拖动调整结束时间"/>}
          </button>;
        })}
        {drag.preview?.day===d && <div className="drag-preview" style={{top:drag.preview.start*unit/60,height:(drag.preview.end-drag.preview.start)*unit/60}}>
          {minuteText(drag.preview.start)}–{minuteText(drag.preview.end)}</div>}
        {today===d && <div className="now-line" style={{top:minutes(state.now)*unit/60}}/>}
      </div>)}
    </div></div>
    <footer className="row cal-foot wrap">{active?<><strong className="cut">{active.title}</strong>
      {short(active.start)} {hm(active.start)} – {hm(active.end)} · {labels[active.color]}
      <button className="icon push" aria-label="关闭详情" onClick={()=>select('')}><X/></button></>:
      <>{(Object.keys(labels) as Color[]).filter(c=>!['yellow','red','suggestion'].includes(c)||items.some(e=>e.color===c))
        .map(c=><span key={c} className={'row legend '+c}>{labels[c]}</span>)}</>}
      {state.calendar.deleted.length>0?<button className="flat push" onClick={()=>setTrash(true)}><Trash2/>已删除 ({state.calendar.deleted.length})</button>:
        <span className="push">{name}</span>}</footer>
    {meeting && <EventEditor state={state} initial={meeting} mutate={mutate} busy={busy} close={close}/>}
    {trash && <Trash state={state} mutate={mutate} busy={busy} close={close}/>}
  </section>;
}
