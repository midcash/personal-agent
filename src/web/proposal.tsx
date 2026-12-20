import {ChevronRight, Sparkles} from 'lucide-react';
import type {Decision, Exchange, Proposal} from '../core/console-contracts.ts';
import {dateOf, hm, weekday, type Mutate} from './api.ts';
import type {Focus} from './calendar.tsx';

export const status = {
  offered:'等待确认', suspended:'等待补充信息，已暂停确认', invalid:'已失效', writing:'写入中',
  unresolved:'结果未决', rejected:'已拒绝', failed:'写入失败', closed:'已结案', done:'已核对',
} satisfies Record<Proposal['status'],string>;

const toolLabels: Record<string,string> = {
  get_time:'换算业务时间', list_events:'查询日历', get_user_profile:'读取偏好', submit_calendar_proposal:'提交草案',
};

export function ExecutionSummary({message, scenario}: {message: Exchange; scenario?: string}) {
  const {model,elapsedMs,writes,verified,tools} = message;
  return <details className="trace">
    <summary><Sparkles size={14}/>执行摘要{tools?.length ? ' · '+tools.length+' 次工具调用' : ''}
      {' · '}{scenario || elapsedMs+' ms'} <ChevronRight size={13}/></summary>
    <div className="trace-line">
      {model || '本地处理'} · {elapsedMs} ms · 写入请求 {writes} 次 · 已核对 {verified} 项
      {tools?.map((name,i)=><div key={i}>{i+1}. {toolLabels[name]} <code>{name}</code></div>)}
    </div>
  </details>;
}

type Change = Proposal['changes'][number];

function displayDate(iso:string) {
  return dateOf(iso)+' '+weekday(iso)+' '+hm(iso);
}

function ChangeRow({change, color, focus}: {change:Change; color:string; focus:(item:Focus)=>void}) {
  const {before,title,start,end,eventId,conflict} = change;
  const note = change.description ?? before?.description;
  return <button className={'task '+color} title="在日历中定位" onClick={()=>focus({start,title,eventId})}>
    <span className="change">
      {before && <span className="previous">
        <span><small>修改前</small>{before.title}</span>
        <time>{displayDate(before.start)} – {hm(before.end)}</time>
        {before.description && <span className="change-note">{before.description}</span>}
      </span>}
      <span><small>{change.kind==='update'?'修改后':'新增'}</small>{title}</span>
      <time>{displayDate(start)} – {hm(end)}</time>
      {note ? <span className="change-note">{note}</span> :
        before?.description && <span className="change-note">清空备注</span>}
      {conflict && <span className="warn">存在冲突，确认时将重新核对</span>}
    </span>
  </button>;
}

type Props = {
  plan: Proposal; busy: boolean; latest: boolean; modelError?: string; mutate: Mutate; focus: (item:Focus)=>void;
};

export function ProposalCard({plan,busy,latest,modelError,mutate,focus}:Props) {
  function decide(action:Decision['action']) {
    if (action==='close' && !window.confirm('已自行核对日历？结案不会补写或撤销任何日程，未决项也不会计为成功。')) return;
    void mutate('/actions',{action,version:plan.version,proposalId:plan.id,eventId:crypto.randomUUID()});
  }
  const waiting = plan.status==='offered';
  const mixed = plan.changes.some(c=>c.kind==='create') && plan.changes.some(c=>c.kind==='update');
  const color = waiting ? 'green' : plan.status==='done' ? 'blue' : plan.status==='unresolved' ? 'yellow' : 'grey';
  const rows = plan.changes.map((change,i)=><ChangeRow key={i} change={change}
    color={change.conflict?'red':color} focus={focus}/>);
  if (plan.status==='invalid') return <div className="history" data-proposal-id={plan.id}>
    <details><summary>草案 v{plan.version} · 已失效</summary>{rows}</details>
    {latest && <button className="outline" disabled={busy||Boolean(modelError)}
      onClick={()=>mutate('/messages',{eventId:crypto.randomUUID(),text:'请根据最新日历重新规划上一份已失效的草案。'})}>
      重新规划</button>}
  </div>;
  return <section className="proposal" data-proposal-id={plan.id}>
    <header>
      <div className="row between"><h3>日程草案 <span className="badge">· v{plan.version}</span></h3>
        <span className="badge">{plan.changes.length} 项变更 · UTC+8</span></div>
      {plan.deadline && <small>{mixed?'新增日程截止':'截止'} {displayDate(plan.deadline)}</small>}
    </header>
    {rows}
    <footer className="row wrap">
      <small>{waiting?'仅预览，尚未写入':status[plan.status]}</small>
      {latest && (waiting || plan.status==='suspended') &&
        <button disabled={busy} className="action outline" onClick={()=>decide('reject')}>拒绝</button>}
      {latest && waiting &&
        <button disabled={busy} className="action primary" onClick={()=>decide('confirm')}>确认安排</button>}
      {latest && plan.status==='unresolved' && <>
        <button disabled={busy} className="action outline" onClick={()=>decide('close')}>手动结案</button>
        <button disabled={busy} className="action primary" onClick={()=>decide('verify')}>核对日历</button>
      </>}
    </footer>
  </section>;
}
