import {useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ArrowUp, Box, ChevronRight, Clock, ClockFading, PanelLeft, PanelRight, Plus, Settings, Sparkles} from 'lucide-react';
import type {ModelMode, Proposal, SessionState, Summary} from '../core/console-contracts.ts';
import {hm, request, short, weekday, type Mutate} from './api.ts';
import type {Focus} from './calendar.tsx';
import {Workspace} from './workspace.tsx';
import {Preferences, ClockMenu, useAppearance} from './preferences.tsx';
import './workbench.css';

const status = {offered:'等待确认',invalid:'已失效',writing:'写入中',unresolved:'结果未决',
  partial:'部分写入',failed:'写入失败',closed:'已结案',done:'已核对'};
const models = {mock:'Mock',flash:'DeepSeek Flash',pro:'DeepSeek Pro'};

function ProposalCard({plan, busy, mutate, focus}: {
  plan: Proposal; busy: boolean; mutate: Mutate; focus: (slot: Focus)=>void;
}) {
  function decide(action: 'confirm'|'reject') {
    void mutate('/actions',{action,version:plan.version,proposalId:plan.id,eventId:crypto.randomUUID()});
  }
  if (plan.status==='invalid') return <details className="history">
    <summary>提案 v{plan.version} · 已失效</summary>
    {plan.slots.map(t=><div key={t.start}>{short(t.start)} {hm(t.start)}　{t.title}</div>)}</details>;
  const waiting = plan.status==='offered';
  return <section className="proposal">
    <header className="row between"><h3>排期提案 <span className="badge">· v{plan.version}</span></h3>
      <span className="badge">{plan.slots.length} 项 · {plan.slots.reduce((sum,t)=>sum+t.minutes,0)} 分钟</span></header>
    {plan.slots.map(t=><button key={t.start} onClick={()=>focus({start:t.start,title:t.title})}
      title={t.output} className={'task '+(t.conflict?'red':t.status==='verified'?'blue':waiting?'green':t.status==='pending'?'yellow':'grey')}>
      <span className="cut">{t.title}</span><time>{short(t.start)} {weekday(t.start)}　{hm(t.start)} – {hm(t.end)}</time>
    </button>)}
    <details className="plan-detail"><summary>产出与约束</summary>
      {plan.slots.map(t=><div key={t.start}>{t.title} → {t.output}</div>)}
      <div>截止 {short(plan.deadline)} {hm(plan.deadline)} · 每日 {plan.preferences.dailyCapMinutes} 分钟</div>
      <div>勿扰 {plan.preferences.quietHours.start} 至 {plan.preferences.quietHours.end} · 缓冲 {plan.preferences.bufferMinutes} 分钟</div>
    </details>
    <footer className="row"><small>{waiting?'仅预览，尚未写入':status[plan.status]}</small>
      {waiting && <><button disabled={busy} className="action outline" onClick={()=>decide('reject')}>拒绝</button>
      <button disabled={busy} className="action primary" onClick={()=>decide('confirm')}>确认安排</button></>}
      {plan.status==='unresolved' && <button disabled={busy} className="action outline"
        onClick={()=>mutate('/messages',{eventId:crypto.randomUUID(),text:'查看排期'})}>核对日历</button>}</footer>
  </section>;
}

function App() {
  const [state,setState] = useState<SessionState>();
  const [list,setList] = useState<Summary[]>([]);
  const [real,setReal] = useState(false);
  const [drafts,setDrafts] = useState<Record<string,string>>({});
  const [settings,setSettings] = useState(false);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const locked = useRef(false);
  const [collapsed,collapse] = useState(innerWidth<=980);
  const [screen,setScreen] = useState(innerWidth);
  const [hide,hidePanel] = useState(false);
  const [width,setWidth] = useState<number>();
  const [other,setOther] = useState(false);
  const [focus,setFocus] = useState<Focus|null>(null);
  const [theme,setTheme] = useAppearance();
  const [defaultModel,setDefault] = useState<ModelMode>('mock');
  const log = useRef<HTMLDivElement>(null);
  const currentId = state?.id;
  const draft = currentId ? drafts[currentId] ?? '' : '';
  const plan = state?.plans.at(-1);
  const mobile = screen<=709;
  const full = hide && !mobile;

  function accept(value: SessionState) {
    setState(value);
    const {id,title,model,updated,status} = value;
    setList(old=>[{id,title,model,updated,status},...old.filter(s=>s.id!==id)]);
    sessionStorage.setItem('session',id);
  }
  async function transact(task: ()=>Promise<SessionState>) {
    if (locked.current) return;
    locked.current=true;
    setError(''); setBusy(true);
    try {
      const value = await task();
      accept(value);
      return value;
    } catch(e) {
      setError(e instanceof Error?e.message:'请检查 Console 服务');
    } finally {locked.current=false;setBusy(false)}
  }
  const mutate: Mutate = (path,payload,method)=>transact(()=>request('/sessions/'+currentId+path,payload,method));
  async function open(id?:string, model: ModelMode=defaultModel, scenario?:string) {
    const result = await transact(()=>id?request('/sessions/'+id):request('/sessions',{model,scenario}));
    if (result) {
      setSettings(false);
      if (screen<=980) collapse(true);
      setOther(false);setFocus(null);
    }
  }
  useEffect(()=>{
    void transact(async()=>{
      const [items,config] = await Promise.all([request<Summary[]>('/sessions'),request<{real:boolean}>('/models')]);
      setReal(config.real);setList(items);
      const id = items.find(s=>s.id===sessionStorage.getItem('session'))?.id ?? items[0]?.id;
      return id?request('/sessions/'+id):request('/sessions',{model:'mock',scenario:'CAL-01'});
    });
    const resize = ()=>{setScreen(innerWidth);if(innerWidth<=980)collapse(true)};
    addEventListener('resize',resize);
    return ()=>removeEventListener('resize',resize);
  },[]);
  useEffect(()=>{
    const key = (e:KeyboardEvent)=>{
      if (document.querySelector('dialog[open]')) return;
      if(e.key==='Escape'){setSettings(false);if(screen<=980)collapse(true)}
      if(e.altKey && e.key.toLowerCase()==='n' && !settings){e.preventDefault();void open()}
    };
    addEventListener('keydown',key);
    return ()=>removeEventListener('keydown',key);
  });
  useEffect(()=>{
    if(log.current) log.current.scrollTop=log.current.scrollHeight;
  },[state?.messages.length,currentId,settings]);
  useEffect(()=>{
    if (!error) return;
    const handle = setTimeout(()=>setError(''),5000);
    return ()=>clearTimeout(handle);
  },[error]);
  if (!state) return <div className="blank"><ClockFading size={34}/>{busy?'正在打开工作台…':'无法打开工作台'}
    {error && <p>{error}</p>}{!busy && <button onClick={()=>location.reload()}>重新加载</button>}</div>;
  function locate(t: Focus) {setFocus(t);setOther(true);hidePanel(false)}
  async function reset() {
    if (!confirm('重置当前模拟环境？当前会话新增的消息、偏好和日历将清除，其他会话不受影响。')) return;
    const result = await mutate('/reset',{});
    if (!result) return;
    setList(old=>old.filter(x=>x.id!==state!.id));
    setFocus(null);setOther(false);setSettings(false);
  }
  function updateDraft(text:string) {setDrafts(old=>({...old,[state!.id]:text}))}
  async function send(text:string) {
    if(!text.trim()||busy)return;
    const result = await mutate('/messages',{text,eventId:crypto.randomUUID()});
    if(result){updateDraft('');if(result.status==='offered')setFocus({start:result.plans.at(-1)!.slots[0].start})}
  }
  function switchModel(next:ModelMode) {
    if ((next==='mock')!==(state!.model==='mock')) {
      if(window.confirm('离线与真实模型使用独立环境。保留原会话并新建 '+models[next]+' 会话？'+
        (next==='mock'?'':'发送消息将调用真实模型，可能产生费用。'))) void open(undefined,next);
    } else void mutate('/model',{model:next},'PATCH');
  }
  const toggle = <button className="icon" aria-label="切换会话列表" onClick={()=>collapse(!collapsed)}><PanelLeft/></button>;
  const hint = busy?'正在处理…':plan?.status==='offered'?
    state.now>=plan.deadline?'截止时间已过，确认时将复核':
    state.now>plan.slots[0].start?'原时段已过，确认时将重新排期':
    plan.slots.some(t=>t.conflict)?'有时段冲突，确认时将重新检查':'有 1 份提案等待确认':
    plan && plan.status!=='invalid'?status[plan.status]+' · 模拟日历':
    state.model==='mock'?'Mock 使用预设任务，支持指定日期与时间':'真实模型 · 仅写入模拟日历';
  return <div id="app" className={collapsed?'narrow':''}>
    {error && <div id="toast" role="alert">{error}</div>}
    {settings?<Preferences theme={theme} setTheme={setTheme} back={()=>setSettings(false)} state={state}
      busy={busy} mutate={mutate} reset={reset} real={real} defaultModel={defaultModel} setDefault={setDefault}
      scenario={name=>open(undefined,'mock',name)}/>:<>
    <div id="veil" onClick={()=>collapse(true)}/>
    <aside className="column" id="side">
      <header className="brand row"><ClockFading size={23}/><b className="wide-only">ChronoMind</b>
        <div className="push wide-only"/>{toggle}</header>
      <button disabled={busy} className="add-chat" aria-label="新建会话" onClick={()=>open()}>
        <Plus/><span className="wide-only">新建会话</span><small className="push wide-only">Alt N</small></button>
      <div className="scroll sessions"><div className="group">最近会话</div>
        {list.map(item=><button key={item.id} className={'session '+(state.id===item.id?'active':'')}
          disabled={busy} onClick={()=>open(item.id)} title={item.title}><span className="cut">{item.title}</span>
          <small className="push">{hm(item.updated)}</small>
          {item.status && ['offered','unresolved','partial','failed'].includes(item.status) && <i className="point"/>}
        </button>)}</div>
      <footer className="row foot"><button onClick={()=>setSettings(true)} aria-label="设置"><Settings/><span className="wide-only">设置</span></button>
        <small className="wide-only">本地环境</small></footer>
    </aside>
    <main id="work" data-session-id={state.id} className={(other?'other ':'')+(full?'focus-chat':'')}
      style={!mobile&&!full&&width?{gridTemplateColumns:'clamp(324px,'+width+'%,calc(100% - 314px)) minmax(0,1fr)'}:{}}>
      <div className="mobile-tabs">{toggle}
        <button className={'tab '+(!other?'active':'')} onClick={()=>setOther(false)}>对话</button>
        <button className={'tab '+(other?'active':'')} onClick={()=>setOther(true)}>工作区</button>
        <button aria-label="设置" className="icon" onClick={()=>setSettings(true)}><Settings/></button></div>
      <section className="column" id="chat" aria-label="对话">
        <header className="head"><h2 className="cut">{state.title}</h2>
          <ClockMenu state={state} mutate={mutate} busy={busy}/>
          {full && <button className="icon" aria-label="展开工作区" onClick={()=>hidePanel(false)}><PanelRight/></button>}
        </header>
        <div className="scroll" id="dialogue" ref={log}><div className="inner" id="log">
          {!state.messages.length && <div className="blank"><ClockFading size={38}/><h2>想安排什么？</h2>
            <p>输入目标和截止时间，或从下面的示例开始。</p>
            {['后天 18:00 前完成 RAG 项目演示','明天 18:00 前学习向量检索，先整理术语表'].map(t=>
              <button key={t} onClick={()=>updateDraft(t)}>{t}<ChevronRight size={14}/></button>)}</div>}
          {state.scenario && <div className="fixture">Mock 示例 · {state.scenario}</div>}
          {state.messages.map((m,i)=>{
            const p = state.plans.find(x=>x.id===m.proposal);
            const repeated = p && state.messages.slice(i+1).some(next=>next.proposal===p.id);
            return <div key={m.runId} data-run-id={m.runId}><div className="bubble">{m.user}</div>
              <div className="answer"><div className="row agent"><ClockFading size={21}/> ChronoMind</div>
                <details className="trace"><summary><Sparkles size={14}/>{p?'排期提案 · '+p.slots.length+' 项任务':m.verified?'已核对 '+m.verified+' 项':'执行摘要'} · {m.elapsedMs} ms <ChevronRight size={13}/></summary>
                  <div className="trace-line">{m.model||'本地处理'} · 创建请求 {m.writes} 次 · 已核对 {m.verified} 项</div></details>
                {m.text && <p>{m.text}</p>}
                {p && !repeated && <ProposalCard plan={p} busy={busy} mutate={mutate} focus={locate}/>}
              </div></div>;
          })}
        </div></div>
        <div className="inner compose">
          <div className="row strip" aria-live="polite"><Clock size={14}/>{hint}</div>
          <form className="composer" onSubmit={e=>{e.preventDefault();void send(draft)}}>
            <textarea rows={2} maxLength={2000} aria-label="发送消息" value={draft} onChange={e=>updateDraft(e.target.value)}
              onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();void send(draft)}}}
              placeholder={state.messages.length?'继续对话，或说明想调整的安排…':'输入你的目标…'} disabled={busy}/>
            <div className="row between">
              <label className="row model"><Box size={15}/><select aria-label="模型" value={state.model} disabled={busy}
                onChange={e=>switchModel(e.target.value as ModelMode)}>
                {Object.entries(models).map(([v,t])=><option disabled={!real && v!=='mock'} value={v} key={v}>{t}</option>)}
              </select></label>
              <button className="primary send" aria-label="发送" disabled={busy||!draft.trim()}><ArrowUp size={19}/></button>
            </div>
          </form>
        </div>
      </section>
      <Workspace key={state.id} state={state} busy={busy} focus={focus} mutate={mutate}
        wide={screen>=1420} onResize={setWidth} onHide={()=>hidePanel(true)}/>
    </main></>}
  </div>;
}
createRoot(document.getElementById('root')!).render(<App/>);
