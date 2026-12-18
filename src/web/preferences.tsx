import {useEffect, useState} from 'react';
import {ArrowLeft, Check, Sun, SlidersHorizontal, Database, Wrench, Clock, ChevronDown, PanelLeft, CalendarDays} from 'lucide-react';
import type {ModelMode,SessionState} from '../core/console-contracts.ts';
import {short,hm,type Mutate} from './api.ts';

export function useAppearance() {
  const [theme,setTheme] = useState(localStorage.getItem('theme') ?? 'auto');
  useEffect(()=>{
    const media=matchMedia('(prefers-color-scheme: dark)');
    const font=localStorage.getItem('font');
    if (font && ['14','16','18'].includes(font)) document.documentElement.style.setProperty('--body-size',font+'px');
    const paint=()=>document.documentElement.classList.toggle('dark',theme==='dark'||theme==='auto'&&media.matches);
    paint();
    localStorage.setItem('theme',theme);
    media.addEventListener('change',paint);
    return ()=>media.removeEventListener('change',paint);
  },[theme]);
  return [theme,setTheme] as const;
}
type Tools = {state:SessionState; mutate:Mutate; busy:boolean};
type Props = Tools & {
  fit:boolean; setFit:(fit:boolean)=>void;
  collapsed:boolean; collapse:(value:boolean)=>void;
  theme:string; setTheme:(v:string)=>void; back:()=>void; real:boolean; reset:()=>void;
  defaultModel: ModelMode; setDefault:(model:ModelMode)=>void; scenario:(name:string)=>void;
};

function TimeEditor({state,mutate,busy,close}:Tools & {close?:()=>void}) {
  async function update(change:string|number) {
    if(await mutate('/clock',{change},'PATCH')) close?.();
  }
  return <div className="time-edit">
    <form className="row wrap" onSubmit={e=>{
      e.preventDefault();
      void update(new FormData(e.currentTarget).get('time')+':00+08:00');
    }}>
      <input type="datetime-local" aria-label="模拟时间 UTC+8" key={state.now} name="time"
        defaultValue={state.now.slice(0,16)} min="1900-01-01T00:00" max="2199-12-31T23:59" required/>
      <button disabled={busy} className="action primary">应用</button>
    </form>
    <div className="row wrap">{[30,60,1440].map((n,i)=>
      <button key={n} className="outline" disabled={busy} onClick={()=>update(n)}>{['+30 分钟','+1 小时','次日'][i]}</button>)}
      <button disabled={busy||state.status!=='offered'} className="outline" onClick={()=>update('expired')}>跳至过期</button></div>
  </div>;
}
export function ClockMenu(props:Tools) {
  const [expanded,show] = useState(false);
  const {now} = props.state;
  if (!props.state.development) return <span className="push row clock" title="UTC+8">
    <Clock size={14}/>{short(now)} {hm(now)}</span>;
  return <div className="push clock-menu">
    <button className="clock" aria-label="模拟时间" aria-expanded={expanded} onClick={()=>show(!expanded)}>
      <Clock size={14}/><span className="clock-label">模拟时间</span>{short(now)} {hm(now)}<ChevronDown size={13}/></button>
    {expanded && <><div className="dismiss" onClick={()=>show(false)}/><div className="flyout">
      <small>模拟时间 · UTC+8</small><TimeEditor {...props} close={()=>show(false)}/></div></>}
  </div>;
}

function ReviewSettings({state,mutate,busy}:Tools) {
  const [time,setTime] = useState(state.reviewTime ?? '22:00');
  const enabled = !!state.reviewTime;
  return <div className="setting-row"><Clock/><div><b>每日复盘提醒</b>
    <small role="status">{enabled?'每天 '+state.reviewTime+' 在对话中提醒':'未开启'} · UTC+8</small></div>
    <input type="time" aria-label="复盘提醒时间" value={time} onChange={e=>setTime(e.target.value)}/>
    <button type="button" className="action outline" disabled={busy||!time||time===state.reviewTime}
      onClick={()=>mutate('/review',{time},'PATCH')}>{enabled?'保存时间':'开启提醒'}</button>
    {enabled && <button type="button" className="flat" disabled={busy}
      onClick={()=>mutate('/review',{time:null},'PATCH')}>关闭提醒</button>}
  </div>;
}

function ScheduleSettings({state,mutate,busy}:Tools) {
  const prefs=state.preferences;
  const [quiet,setQuiet]=useState(prefs.quietHours);
  const [saved,setSaved]=useState(false);
  const minutes=(s:string)=>Number(s.slice(0,2))*60+Number(s.slice(3));
  const diff=(minutes(quiet.end)-minutes(quiet.start)+1440)%1440;
  return <><ReviewSettings state={state} mutate={mutate} busy={busy}/>
  <form onChange={()=>setSaved(false)} onSubmit={async e=>{
    e.preventDefault();
    const form=new FormData(e.currentTarget);
    const result=await mutate('/preferences',{
      quietHours:quiet,dailyCapMinutes:Number(form.get('cap')),bufferMinutes:Number(form.get('gap')),
      slotMaxMinutes:Number(form.get('slotMaxMinutes')),
      notes:String(form.get('notes')).split('\n').map(x=>x.trim()).filter(Boolean),
    },'PATCH');
    setSaved(!!result);
  }}>
    <p>{state.development?'仅适用于「'+state.title+'」。':'个人日历的排期偏好。'}确认提案时会重新核对硬性约束。</p>
    <h2 className="section">时间约束</h2>
    <div className="setting-row"><Clock/><div><b>勿扰时段</b><small>{!diff?'起止时间不能相同':
      (quiet.end<quiet.start?'次日结束，':'')+'共 '+Math.floor(diff/60)+' 小时 '+diff%60+' 分钟'}</small></div>
      <div className="row wrap"><input type="time" required aria-label="勿扰开始" value={quiet.start}
        onChange={e=>setQuiet({...quiet,start:e.target.value})}/>至
        <input type="time" required aria-label="勿扰结束" value={quiet.end}
          onChange={e=>setQuiet({...quiet,end:e.target.value})}/></div></div>
    <div className="setting-row"><SlidersHorizontal/><div><b>每日上限</b><small>每天最多安排的任务时长</small></div>
      <input type="number" required aria-label="每日上限" name="cap" min={30} max={480} defaultValue={prefs.dailyCapMinutes}/> 分钟</div>
    <div className="setting-row"><Clock/><div><b>单次时长上限</b><small>包括延长的时间，最多 120 分钟</small></div>
      <input type="number" required aria-label="单次时长上限" name="slotMaxMinutes" min={Math.max(20,prefs.slotMinMinutes)} max={120}
        defaultValue={prefs.slotMaxMinutes}/> 分钟</div>
    <div className="setting-row"><Clock/><div><b>任务缓冲</b><small>相邻任务的最短间隔</small></div>
      <input type="number" required aria-label="任务缓冲" name="gap" min={0} max={60} defaultValue={prefs.bufferMinutes}/> 分钟</div>
    <h2 className="section">软偏好</h2>
    <textarea className="field" name="notes" aria-label="软偏好" placeholder="每行一条，例如先整理术语表" rows={4} defaultValue={state.soft.join('\n')}/>
    <div className="row setting-row"><button className="action primary" disabled={!diff||busy}>保存偏好</button>
      <small role="status">{saved?'已保存':'最多 20 条，每条 200 字'}</small></div>
  </form></>;
}

function DeveloperTools(props:Props) {
  const {state,busy,mutate,scenario,back} = props;
  const [notice,setNotice]=useState('');
  async function inject(kind:string) {
    const value = await mutate('/faults',{kind});
    if (!value) return;
    if (kind==='repeat') setNotice('已重投上一条消息，消息 ID 保持不变。');
    else if (['conflict','old','duplicate'].includes(kind)) back();
    else setNotice(kind==='none'?'已取消故障':'下一次创建日程时生效。');
  }
  return <>
    <p>当前会话 · {state.title}</p>
    <h2 className="section">预设场景</h2><p>使用独立 Mock 环境，保留当前会话。</p>
    <div className="tools">{[['GOAL-01','补充截止时间'],['CAL-01','确认排期'],['CAL-03','日历冲突'],['PREF-01','首次偏好']].map(([id,label])=>
      <button key={id} disabled={busy} onClick={()=>scenario(id)}><small>{id}</small>{label}</button>)}</div>
    <h2 className="section">模拟时间 · UTC+8</h2><TimeEditor {...props}/>
    <h2 className="section">异常注入</h2>
    <div className="row wrap">{[['conflict','插入冲突'],['repeat','同 ID 重投'],['duplicate','重复确认'],['old','旧提案测试']].map(([id,label])=>
      <button key={id} disabled={busy} className="outline" onClick={()=>inject(id)}>{label}</button>)}</div>
    <div className="setting-row"><Wrench/><div><b>下一次 Agent 日历写入</b><small>仅触发一次，诊断接口仍可独立读取日历</small></div>
      <select aria-label="单次故障" disabled={busy} value={state.fault} onChange={e=>inject(e.target.value)}>
        <option value="none">正常</option><option value="reject">权限拒绝</option>
        <option value="lost">回执丢失</option><option value="lost-read">回执丢失且首次回读失败</option>
      </select></div><p role="status">{notice}</p>
    <button className="action outline warn" disabled={busy} onClick={props.reset}>重置当前环境</button>
  </>;
}

export function Preferences(props:Props) {
  const {theme,setTheme,back,defaultModel,setDefault,real} = props;
  const [tab,choose]=useState('外观');
  const pages = {'外观':Sun,'排期偏好':SlidersHorizontal,'模型与数据':Database,'开发者工具':Wrench};
  const [font,setFont]=useState(localStorage.getItem('font')||'14');
  const [days,setDays]=useState(localStorage.getItem('calendarDays')||'0');
  return <section id="settings">
    <nav><button className="back" onClick={back}><ArrowLeft/>返回</button><h2>设置</h2>
      {Object.entries(pages).filter(([label])=>props.state.development||label!=='开发者工具').map(([label,Icon])=><button key={label} onClick={()=>choose(label)}
        className={tab===label?'active':''}><Icon/>{label}</button>)}</nav>
    <div className="scroll" key={tab}><article><h1>{tab}</h1>
      {tab==='排期偏好'?<ScheduleSettings {...props}/>:tab==='开发者工具'?<DeveloperTools {...props}/>:
        tab==='模型与数据'?!props.state.development?<><div className="setting-row">
          <Database/><div><b>DeepSeek {props.state.model==='pro'?'Pro':'Flash'}</b>
          <small>可在输入框切换模型。发送消息可能产生费用。</small></div></div>
          <div className="setting-row"><Database/><div><b>本地个人空间</b>
          <small>会话、偏好、任务和日程保存在本机。重启服务后自动恢复。</small></div></div>
        </>:<>
          <div className="setting-row"><Database/><div><b>新会话默认模型</b>
            <small>{real?'选择 DeepSeek 后发送规划请求会产生真实调用。':'未配置 DeepSeek，当前仅支持 Mock。'}</small></div>
            <select value={defaultModel} aria-label="新会话默认模型" onChange={e=>setDefault(e.target.value as ModelMode)}>
              <option value="mock">Mock</option><option value="flash" disabled={!real}>DeepSeek Flash</option>
              <option value="pro" disabled={!real}>DeepSeek Pro</option></select></div>
          <div className="setting-row"><Database/><div><b>测试数据</b>
            <small>测试会话独立存储。重置只影响当前会话，个人数据不受影响。</small></div>
            <button className="action outline warn" disabled={props.busy} onClick={props.reset}>重置当前环境</button></div>
        </>:<><p>仅在当前浏览器中生效</p>
      <h2 className="section">配色方案</h2><div className="choices">
        {[['auto','跟随系统'],['light','浅色'],['dark','深色']].map(([key,label])=>
          <button key={key} className={theme===key?'active':''} onClick={()=>setTheme(key)}>
            <span className="scene"><span className={'mini '+(key==='dark'?'night':'')}><i/></span>
              {key==='auto'&&<span className="mini night half"><i/></span>}
              {theme===key&&<span className="checked"><Check size={13}/></span>}</span>{label}
          </button>)}</div>
      <div className="setting-row"><SlidersHorizontal/><div><b>对话字号</b><small>调整消息正文的显示大小</small></div><div className="seg">
        {['14','16','18'].map((n,i)=><button className={font===n?'active':''} key={n} onClick={()=>{
          setFont(n);localStorage.setItem('font',n);document.documentElement.style.setProperty('--body-size',n+'px');
        }}>{['标准','大','特大'][i]}</button>)}</div></div>
      <h2 className="section">工作台</h2>
      {props.state.development && <div className="setting-row desktop"><PanelLeft/><div><b>会话侧栏</b><small>收起后保留新建与设置入口</small></div>
        <div className="seg"><button className={!props.collapsed?'active':''} onClick={()=>props.collapse(false)}>展开</button>
          <button className={props.collapsed?'active':''} onClick={()=>props.collapse(true)}>收起</button></div></div>}
      <div className="setting-row"><CalendarDays/><div><b>日历视图</b><small>自动模式根据右栏宽度调整</small></div>
        <div className="seg">{['0','3','7'].map((value,i)=><button key={value} className={days===value?'active':''}
          onClick={()=>{setDays(value);localStorage.setItem('calendarDays',value)}}>{['自动','三日','周'][i]}</button>)}</div></div>
      <div className="setting-row desktop"><SlidersHorizontal/><div><b>界面大小</b><small>自适应模式根据窗口大小缩放工作区。</small></div>
        <div className="seg"><button className={props.fit?'active':''} onClick={()=>props.setFit(true)}>自适应</button>
        <button className={!props.fit?'active':''} onClick={()=>props.setFit(false)}>原始大小</button></div></div></>}
    </article></div>
  </section>;
}
