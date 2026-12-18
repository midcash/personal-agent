import {useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent, type RefObject} from 'react';
import {ChevronLeft, ChevronRight, Plus, X} from 'lucide-react';
import type {SessionState} from '../core/console-contracts.ts';
import {request, dateOf, hm, short, weekday, type Mutate} from './api.ts';

const labels = {blue:'已写入',green:'待确认',grey:'已有日程',red:'冲突',yellow:'未决'};
type Color = keyof typeof labels;
type Block = {id: string; title: string; start: string; end: string; color: Color};
export type Focus = {start: string; title?: string};
export type PaneProps = {state: SessionState; mutate: Mutate; busy: boolean; focus: Focus | null};
const minutes = (iso: string) => Number(iso.slice(11,13))*60 + Number(iso.slice(14,16));

function blocks(state: SessionState): Block[] {
  const pending = state.plans.flatMap(p => p.slots.filter(t => t.status === 'pending'));
  const items: Block[] = [
    ...state.calendar.primary.map(e => ({...e, color: 'grey' as const})),
    ...state.calendar.study.map(e => ({...e, color: pending.some(t => t.start === e.start && t.title === e.title)
      ? 'yellow' as const : 'blue' as const})),
  ];
  for (const plan of state.plans) {
    plan.slots.forEach((t,i) => {
      if (plan.status === 'offered' || (t.status === 'pending' && !items.some(e =>
        e.color === 'yellow' && e.start === t.start && e.title === t.title))) {
        items.push({...t, id: plan.id+i, color: t.status === 'pending' ? 'yellow' : t.conflict ? 'red' : 'green'});
      }
    });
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

function Meeting({initial, busy, mutate, close}: Pick<PaneProps,'mutate'|'busy'> & {
  initial: {date:string; start:string; end:string}; close: (date?: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error,setError] = useState('');
  useEffect(() => {ref.current?.showModal()},[]);
  async function submit(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    const fields = new FormData(ev.currentTarget);
    const date = String(fields.get('day'));
    const stamp = (field: string) => date+'T'+fields.get(field)+':00+08:00';
    if (stamp('start') >= stamp('end')) return setError('结束时间必须晚于开始时间');
    const result = await mutate('/calendar/events', {title: fields.get('title'),start: stamp('start'), end: stamp('end')});
    if (result) close(date);
    else setError('添加失败，请检查名称和时间');
  }
  return <dialog ref={ref} onCancel={() => close()}>
    <form onSubmit={submit}><header className="row between"><h2>添加模拟日程</h2>
      <button type="button" className="icon" aria-label="关闭" onClick={()=>close()}><X/></button></header>
      <label>日程名称<input className="field" name="title" required maxLength={80} defaultValue="临时会议"/></label>
      <label>日期<input type="date" name="day" required defaultValue={initial.date}/></label>
      <div className="row wrap"><label>开始<input type="time" required name="start" defaultValue={initial.start}/></label>
        <label>结束<input type="time" required name="end" defaultValue={initial.end}/></label></div>
      <p className="note">加入模拟主日历，作为固定安排。确认提案时会重新检查冲突。</p>
      <p role="alert" className="warn">{error}</p>
      <footer><button type="button" className="action outline" onClick={()=>close()}>取消</button>
        <button disabled={busy} className="action primary">添加日程</button></footer>
    </form>
  </dialog>;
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
  const [meeting,setMeeting] = useState<{date:string;start:string;end:string}>();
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
      setAnchor(dateOf(focus.start));
      select(items.find(t=>t.start===focus.start && t.title===focus.title)?.id ?? '');
    }
  }
  useEffect(()=>{
    fetchDays(ticket,anchor,count,0,days=>{setWeek(days);setError('')},()=>setError('无法加载日历'));
  },[anchor,count]);
  useEffect(()=>{
    if (!hours.current) return;
    const pos = focus && week.includes(dateOf(focus.start)) ? minutes(focus.start)/60-1.5 : 7.72;
    hours.current.scrollTop = Math.max(0,pos*unit);
  },[unit,week,focus]);
  function move(offset: number) {
    select('');
    fetchDays(ticket,anchor,count,offset,days=>{setAnchor(days[0]);setWeek(days);setError('')},
      ()=>setError('无法加载日历'));
  }
  function add() {
    const example = items.find(e=>e.id===selected && e.color==='green') ??
      items.find(e=>e.color==='green' && week.includes(dateOf(e.start)));
    setMeeting(example?{date:dateOf(example.start),start:hm(example.start),end:hm(example.end)}
      :{date:anchor,start:'10:00',end:'11:00'});
  }
  return <section className="column" id="calendar" aria-label="模拟日历"
    style={{'--days':count,'--hour':unit+'px','--count':24} as CSSProperties}>
    <div className="row toolbar">
      <h2>{anchor.slice(0,4)} 年 {Number(anchor.slice(5,7))} 月</h2>
      <button className="icon" aria-label="上一页" onClick={()=>move(-count)}><ChevronLeft/></button>
      <button className="icon" aria-label="下一页" onClick={()=>move(count)}><ChevronRight/></button>
      <button className="outline" onClick={()=>{setAnchor(today); select('')}}>今天</button>
      <div className="push seg">{[3,7].map(v=><button key={v} className={count===v?'active':''} onClick={()=>setView(v)}>{v===3?'三日':'周'}</button>)}</div>
      <button onClick={add} disabled={busy} className="primary" aria-label="添加模拟日程"><Plus/>日程</button>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="days"><span className="zone">UTC+8</span>{week.map(d=>
      <div className={'day '+(today===d?'now':'')} key={d}>{weekday(d)}<b>{Number(d.slice(8))}</b></div>)}</div>
    <div id="hours" ref={hours}><div className="sheet">
      <div className="axis">{Array.from({length:23},(_,i)=><span key={i} style={{top:unit*(i+1)}}>{String(i+1).padStart(2,'0')}:00</span>)}</div>
      {week.map(d=><div key={d} className={'track '+(today===d?'today':['周六','周日'].includes(weekday(d))?'weekend':'')}>
        {layout(items.filter(e=>dateOf(e.start)===d)).map(({e,column,width})=>{
          const height = (minutes(e.end)-minutes(e.start))*unit/60-4;
          const info = [e.title,short(d),hm(e.start)+' – '+hm(e.end),labels[e.color]].join(' · ');
          return <button key={e.id} onClick={()=>select(e.id)} title={info} aria-label={info}
            className={'event '+e.color+(selected===e.id?' selected':'')} style={{top:minutes(e.start)*unit/60+2,
              height:Math.max(16,height),width:'calc('+width+'% - 4px)',left:'calc('+column*width+'% + 2px)'}}>
            <b>{e.title}</b>{height>=35 && <time>{hm(e.start)}</time>}
          </button>;
        })}
        {today===d && <div className="now-line" style={{top:minutes(state.now)*unit/60}}/>}
      </div>)}
    </div></div>
    <footer className="row cal-foot wrap">{active?<><strong className="cut">{active.title}</strong>
      {short(active.start)} {hm(active.start)} – {hm(active.end)} · {labels[active.color]}
      <button className="icon push" aria-label="关闭详情" onClick={()=>select('')}><X/></button></>:
      <>{(Object.keys(labels) as Color[]).filter(c=>!['yellow','red'].includes(c)||items.some(e=>e.color===c))
        .map(c=><span key={c} className={'row legend '+c}>{labels[c]}</span>)}<span className="push">模拟日历</span></>}</footer>
    {meeting && <Meeting initial={meeting} mutate={mutate} busy={busy} close={d=>{setMeeting(undefined);if (d) {setAnchor(d);select('')}}}/>}
  </section>;
}
