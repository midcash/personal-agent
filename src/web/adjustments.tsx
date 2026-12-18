import {useState} from 'react';
import {ArrowRight, ChevronRight, Lightbulb, Pencil} from 'lucide-react';
import type {Adjustment} from '../core/console-contracts.ts';
import {hm, short, previewId, type Mutate} from './api.ts';
import type {Focus} from './calendar.tsx';

type Insert = (example:string,selectTime?:boolean)=>void;

const examples = [
  ['顺延','联调整体顺延 30 分钟'],
  ['改期','把整理脚本改到明天 15:00'],
  ['并行','把学习安排在动车上，30 分钟'],
  ['复盘','复盘今天'],
  ['纠正','联调实际花了 60 分钟，异常处理还要半小时。脚本写完了。'],
  ['续排','安排明天'],
];

export function Examples({insert,disabled}:{insert:Insert; disabled:boolean}) {
  const [visible,show] = useState(false);
  return <div className="examples" onBlur={e=>{
    if (!e.currentTarget.contains(e.relatedTarget)) show(false);
  }} onKeyDown={e=>{if (e.key==='Escape') show(false)}}>
    <button type="button" className="flat" aria-expanded={visible} disabled={disabled}
      onClick={()=>show(!visible)}><Lightbulb size={14}/>常用说法</button>
    {visible && <div className="example-list scroll">
      <small>选择一句填入对话框，修改后发送</small>
      {examples.map(([label,text])=><button type="button" key={label} onClick={()=>{
        show(false);insert(text);
      }}><small>{label}</small><span>{text}</span><ChevronRight size={14}/></button>)}
    </div>}
  </div>;
}

const labels: Record<Adjustment['status'],string> = {
  offered:'等待确认',rejected:'已拒绝',invalid:'已失效',writing:'写入中',unresolved:'结果未决',closed:'已手动结案',done:'已核对',
};

function interval(start:string,end:string) {
  return short(start)+' '+hm(start)+'–'+hm(end);
}

export function AdjustmentCard({change,mutate,busy,focus,insert,hasDraft,reply}:{
  change:Adjustment; mutate:Mutate; busy:boolean; focus:(target:Focus)=>void;
  insert:Insert; hasDraft:boolean; reply:string;
}) {
  const {id,status,items}=change;
  const waiting=status==='offered';
  const check=status==='unresolved'||status==='writing';
  const extend=items.find(t=>t.extend);
  function decide(action:'confirm'|'reject'|'verify'|'close') {
    if (action==='close' && !window.confirm('已手动检查这组日程？未核实的项会保留记录，不计为成功，不补写。')) return;
    void mutate('/adjustments',{id,eventId:crypto.randomUUID(),action});
  }
  return <section className="proposal adjustment" aria-label="日程调整方案" data-adjustment-id={id}>
    <header className="row between"><h3>日程调整 · {items.length} 项</h3>
      <small>{labels[status]}</small></header>
    {!reply.includes(change.reason) && <div className="adjustment-reason">{change.reason}</div>}
    {items.map((t,i)=><button className="change-row" key={i}
      onClick={()=>focus({start:t.start,title:t.title,preview:waiting?previewId(id,i):undefined})}>
      <span className="row"><small>{t.extend?'延长':t.parallelWith?'并行':t.id?'改期':'新增'}</small>
        <b>{t.title}</b><ChevronRight className="push" size={13}/></span>
      <span className="row wrap">
        {t.fromStart && t.fromEnd && <><time aria-label="原时段">{interval(t.fromStart,t.fromEnd)}</time><ArrowRight size={13}/></>}
        <time aria-label="新时段">{interval(t.start,t.end)}</time>
      </span>
    </button>)}
    {waiting && <footer className="row wrap">
      {extend && <button className="flat" disabled={busy||hasDraft} onClick={()=>insert(extend.title+'延长到 '+hm(extend.end),true)}>
        <Pencil size={13}/>自定义时间</button>}
      <button className="action outline push" disabled={busy} onClick={()=>decide('reject')}>保持原计划</button>
      <button className="action primary" disabled={busy} onClick={()=>decide('confirm')}>确认调整</button>
    </footer>}
    {check && <footer className="row wrap"><small>只核对已发生的写入</small>
      {status==='unresolved' && <button className="flat" disabled={busy} onClick={()=>decide('close')}>手动结案</button>}
      <button className="action outline" disabled={busy} onClick={()=>decide('verify')}>核对日历</button>
    </footer>}
  </section>;
}
