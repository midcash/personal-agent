import {useEffect, useEffectEvent, useRef, useState, type CSSProperties} from 'react';
import {createRoot} from 'react-dom/client';
import {ArrowUp, Box, ChevronDown, ChevronRight, Clock, PanelLeft, PanelRight, Plus, Settings} from 'lucide-react';
import type {ModelMode, SessionState, Summary} from '../core/console-contracts.ts';
import {hm, request, type Mutate} from './api.ts';
import {ProposalCard, ExecutionSummary, status} from './proposal.tsx';
import type {Focus} from './calendar.tsx';
import {Workspace} from './workspace.tsx';
import {Preferences, ClockMenu, useAppearance} from './preferences.tsx';
import './workbench.css';

const examples = ['明天忙吗？','明天下午安排一小时阅读','把阅读挪到后天下午'];
const models = {mock:'Mock',flash:'DeepSeek Flash',pro:'DeepSeek Pro'};

function Mark({size}:{size:number}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20.8 10a9.3 9.3 0 1 1-7-7.1M11.8 6.8v5.3l3.8 2.3"/>
    <path fill="currentColor" stroke="none" d="M19 0q.6 4.3 5 5-4.5.6-5 5-.7-4.4-5-5 4.3-.7 5-5"/>
  </svg>;
}

function App() {
  const [state,setState] = useState<SessionState>();
  const [list,setList] = useState<Summary[]>([]);
  const [real,setReal] = useState(false);
  const [drafts,setDrafts] = useState<Record<string,string>>({});
  const [settings,setSettings] = useState(false);
  const [error,setError] = useState('');
  // The workbench opens a session on mount. Start busy so the first frame never shows the failure page.
  const [busy,setBusy] = useState(true);
  const locked = useRef(true);
  const [railHidden,setRailHidden] = useState(localStorage.getItem('rail')==='closed');
  const [drawerClosed,setDrawerClosed] = useState(true);
  const [screen,setScreen] = useState({width:innerWidth,height:innerHeight});
  const collapsed = screen.width<=980 ? drawerClosed : railHidden;
  const collapse = screen.width<=980 ? setDrawerClosed : setRailHidden;
  const [fit,setFit] = useState(localStorage.getItem('layout') !== 'native');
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
  const mobile = screen.width<=709;
  // Fit a three-column reading area into short desktop windows. Never shrink phone controls.
  const density = fit && !mobile
    ? Math.max(.8,Math.min(1,Math.round(Math.min(screen.width/1440,screen.height/810)*20)/20)) : 1;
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
    return settle(task);
  }
  // Run a task that already holds the lock, then release it.
  async function settle(task: ()=>Promise<SessionState>) {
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
      setDrawerClosed(true);
      setOther(false);setFocus(null);
    }
  }
  // The initial state already holds the lock for this first load.
  const openInitial = useEffectEvent(()=>settle(async()=>{
    const [items,config] = await Promise.all([
      request<Summary[]>('/sessions'),
      request<{real:boolean; mode:'personal'|'dev'}>('/models'),
    ]);
    setReal(config.real);setList(items);
    if (config.mode === 'personal' && items[0]) return request('/sessions/'+items[0].id);
    const id = items.find(s=>s.id===sessionStorage.getItem('session'))?.id ?? items[0]?.id;
    return id?request('/sessions/'+id):request('/sessions',{model:'mock',scenario:'CAL-01'});
  }));
  useEffect(()=>{
    void openInitial();
    const resize = ()=>{
      setScreen({width:innerWidth,height:innerHeight});
      if(innerWidth>980)setDrawerClosed(true);
    };
    addEventListener('resize',resize);
    return ()=>removeEventListener('resize',resize);
  },[]);
  useEffect(()=>{
    const key = (e:KeyboardEvent)=>{
      if (document.querySelector('dialog[open]')) return;
      if(e.key==='Escape'){setSettings(false);setDrawerClosed(true)}
      if(e.altKey && e.key.toLowerCase()==='n' && !settings && state?.mode==='dev'){e.preventDefault();void open()}
    };
    addEventListener('keydown',key);
    return ()=>removeEventListener('keydown',key);
  });
  useEffect(()=>{
    if(log.current) log.current.scrollTop=state?.messages.length===1 ? 0 : log.current.scrollHeight;
  },[state?.messages.length,currentId,settings]);
  useEffect(()=>{
    if (!error) return;
    const handle = setTimeout(()=>setError(''),5000);
    return ()=>clearTimeout(handle);
  },[error]);
  if (!state) return <div className="blank"><Mark size={34}/>{busy?'正在打开工作台…':'无法打开工作台'}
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
    if(result){
      updateDraft('');
      const offer=result.plans.at(-1);
      if(offer?.status==='offered' && offer.id!==plan?.id) setFocus({start:offer.changes[0].start});
    }
  }
  function switchModel(next:ModelMode) {
    if (state!.mode === 'personal') {
      if (state!.model === 'mock' && next !== 'mock' &&
        !window.confirm('切换到 '+models[next]+'？保留当前个人日历与偏好，发送消息将调用真实模型，可能产生费用。')) return;
      void mutate('/model',{model:next},'PATCH');
      return;
    }
    if ((next==='mock')!==(state!.model==='mock')) {
      if(window.confirm('离线与真实模型使用独立环境。保留原会话并新建 '+models[next]+' 会话？'+
        (next==='mock'?'':'发送消息将调用真实模型，可能产生费用。'))) void open(undefined,next);
    } else void mutate('/model',{model:next},'PATCH');
  }
  const toggle = <button className="icon" aria-label="切换会话列表" onClick={()=>collapse(!collapsed)}><PanelLeft/></button>;
  const hint = busy?'正在处理…':state.modelError?state.modelError:plan?.status==='offered'?
    plan.deadline && state.now>=plan.deadline?'截止时间已过，确认时将复核':
    plan.changes.some(t=>state.now>t.start)?'原时段已过，请重新规划':
    plan.changes.some(t=>t.conflict)?'有冲突，确认时将复核':'有 1 份草案等待确认':
    plan ? status[plan.status]+' · 本地日历':
    state.model==='mock'?'Mock 只支持预设示例':'真实模型 · 确认后写入本地日历';
  const cardProps = {busy,mutate,focus:locate,modelError:state.modelError};
  return <div id="frame" style={{'--density':density} as CSSProperties}>
  <div id="app" className={collapsed?'narrow':''}>
    {error && <div id="toast" role="alert">{error}</div>}
    {settings?<Preferences theme={theme} setTheme={setTheme} back={()=>setSettings(false)} state={state}
      busy={busy} mutate={mutate} reset={reset} real={real} defaultModel={defaultModel} setDefault={setDefault}
      collapsed={collapsed} collapse={next=>{collapse(next);localStorage.setItem('rail',next?'closed':'open')}}
      fit={fit} setFit={value=>{setFit(value);localStorage.setItem('layout',value?'fit':'native')}}
      scenario={name=>open(undefined,'mock',name)}/>:<>
    <div id="veil" onClick={()=>collapse(true)}/>
    <aside className="column" id="side">
      <header className="brand row"><Mark size={23}/><b className="wide-only">ChronoMind</b>
        <div className="push wide-only"/>{toggle}</header>
      {state.mode==='dev' && <>
      <button disabled={busy} className="add-chat" aria-label="新建会话" onClick={()=>open()}>
        <Plus/><span className="wide-only">新建会话</span><small className="push wide-only">Alt N</small></button>
      <div className="scroll sessions"><div className="group">最近会话</div>
        {list.map(item=><button key={item.id} className={'session '+(state.id===item.id?'active':'')}
          disabled={busy} onClick={()=>open(item.id)} title={item.title}><span className="cut">{item.title}</span>
          <small className="push">{hm(item.updated)}</small>
          {item.status && ['offered','suspended','unresolved','failed'].includes(item.status) && <i className="point"/>}
        </button>)}</div></>}
      {state.mode==='personal' && <div className="scroll sessions"/>}
      <footer className="row foot"><button onClick={()=>setSettings(true)} aria-label="设置"><Settings/><span className="wide-only">设置</span></button>
        <small className="wide-only">{state.mode==='personal'?'个人空间':'开发模式'}</small></footer>
    </aside>
    <main id="work" data-session-id={state.id} className={(other?'other ':'')+(full?'focus-chat':'')}
      style={!mobile&&!full&&width?{gridTemplateColumns:'clamp(324px,'+width+'%,calc(100% - 314px)) minmax(0,1fr)'}:{}}>
      <div className="mobile-tabs">{toggle}
        <button className={'tab '+(!other?'active':'')} onClick={()=>setOther(false)}>对话</button>
        <button className={'tab '+(other?'active':'')} onClick={()=>setOther(true)}>工作区</button>
        <button aria-label="设置" className="icon" onClick={()=>setSettings(true)}><Settings/></button></div>
      <section className="column" id="chat" aria-label="对话">
        <header className="head"><h2 className="cut">{state.title}</h2>
          {state.mode==='dev' && <ClockMenu state={state} mutate={mutate} busy={busy}/>}
          {full && <button className="icon" aria-label="展开工作区" onClick={()=>hidePanel(false)}><PanelRight/></button>}
        </header>
        <div className="scroll" id="dialogue" ref={log}><div className="inner" id="log">
          {!state.messages.length && !plan && <div className="blank"><Mark size={38}/><h2>想安排什么？</h2>
            <p>{state.model==='mock'?'Mock 使用预设示例，可先安排阅读再尝试改期。':'查日程、安排时间，或聊聊你的计划。'}</p>
            {examples.map(t=>
              <button key={t} onClick={()=>updateDraft(t)}>{t}<ChevronRight size={14}/></button>)}</div>}
          {state.messages.map((m,i)=>{
            const p = state.plans.find(x=>x.id===m.proposal);
            const repeated = p && state.messages.slice(i+1).some(next=>next.proposal===p.id);
            return <div key={m.runId} data-run-id={m.runId}><div className="bubble">{m.user}</div>
              <div className="answer"><div className="row agent"><Mark size={21}/> ChronoMind</div>
                <ExecutionSummary message={m} scenario={i===0?state.scenario:undefined}/>
                {m.text && <p>{m.text}</p>}
                {m.proposal && !p && <small>历史提案仅供查看，无法执行。</small>}
                {p && !repeated && <>
                  {m.text!==p.summary && <p>{p.summary}</p>}
                  <ProposalCard plan={p} latest={plan?.id===p.id} {...cardProps}/>
                </>}
              </div></div>;
          })}
          {plan && !state.messages.some(m=>m.proposal===plan.id) && <div className="answer">
            <p>{plan.summary}</p><ProposalCard plan={plan} latest {...cardProps}/>
          </div>}
        </div></div>
        <div className="inner compose">
          <div className="row strip" aria-live="polite"><Clock size={14}/>{hint}
            {state.model==='mock' && <label className="row model push">示例<ChevronDown size={13}/>
              <select aria-label="Mock 示例" disabled={busy} value="" onChange={e=>updateDraft(e.target.value)}>
                <option disabled value="">填入示例</option>
                {examples.map(text=><option key={text}>{text}</option>)}
              </select></label>}
          </div>
          <form className="composer" onSubmit={e=>{e.preventDefault();void send(draft)}}>
            <textarea rows={2} maxLength={2000} aria-label="发送消息" value={draft} onChange={e=>updateDraft(e.target.value)}
              onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();void send(draft)}}}
              placeholder={state.modelError?'模型不可用，可先在右侧管理本地日历…':state.messages.length?'继续对话，或说明想调整的安排…':'输入你的目标…'} disabled={busy||Boolean(state.modelError)}/>
            <div className="row between">
              <label className="row model"><Box size={15}/>{models[state.model]}<ChevronDown size={13}/><select aria-label="模型" value={state.model} disabled={busy}
                onChange={e=>switchModel(e.target.value as ModelMode)}>
                {Object.entries(models).map(([v,t])=><option disabled={!real && v!=='mock'} value={v} key={v}>{t}</option>)}
              </select></label>
              <button className="primary send" aria-label="发送" disabled={busy||Boolean(state.modelError)||!draft.trim()}><ArrowUp size={19}/></button>
            </div>
          </form>
        </div>
      </section>
      <Workspace key={state.id} state={state} busy={busy} focus={focus} mutate={mutate}
        wide={screen.width/density>=1420} onResize={setWidth} onHide={()=>hidePanel(true)}/>
    </main></>}
  </div></div>;
}
createRoot(document.getElementById('root')!).render(<App/>);
