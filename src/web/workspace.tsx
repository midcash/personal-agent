import {useState, type ComponentType, type PointerEvent} from 'react';
import {CalendarDays, Columns2, Image, ListChecks, PanelRight, Plus, X, type LucideIcon} from 'lucide-react';
import {Calendar, type PaneProps} from './calendar.tsx';
import {Wallpaper} from './wallpaper.tsx';
import {Tasks} from './tasks.tsx';

type View = {key: string; label: string; icon: LucideIcon; content: ComponentType<PaneProps>};
const home: View = {key:'calendar',label:'日历',icon:CalendarDays,content:Calendar};
const tasks: View = {key:'tasks',label:'任务',icon:ListChecks,content:Tasks};
const placeholder: View = {key:'wallpaper',label:'新标签页',icon:Image,content:Wallpaper};

export function Workspace({onResize, onHide, wide, ...props}: PaneProps & {
  onResize:(n?:number)=>void; onHide:()=>void; wide:boolean;
}) {
  const [tabs,setTabs] = useState([home,tasks]);
  const [active,activate] = useState(home.key);
  const [split,setSplit] = useState(false);
  const divided = wide && split;
  const visible = (key:string) => divided ? key===home.key || key===(active===home.key?tasks.key:active) : active===key;
  // Reveal the calendar before its scroll effect runs, once per focus request.
  const [lastFocus,setLastFocus] = useState(props.focus);
  if (lastFocus !== props.focus) {
    setLastFocus(props.focus);
    if (props.focus) activate(home.key);
  }
  function open(tab: View) {
    setTabs(old=>old.some(v=>v.key===tab.key)?old:[...old,tab]);
    activate(tab.key);
  }
  function close(key: string) {
    setTabs(tabs.filter(t=>t.key!==key));
    activate(home.key); setSplit(false);
  }
  function resize(e: PointerEvent<HTMLDivElement>) {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const box = document.getElementById('work')!.getBoundingClientRect();
    onResize(Math.min(65,Math.max(30,(e.clientX-box.left)*100/box.width)));
  }
  return <section className="column" id="right">
    <div id="grip" title="拖动调整宽度，双击恢复" onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={resize} onDoubleClick={()=>onResize()}/>
    <header className="head" id="tabs">
      {tabs.map(t=><div className="row tab-group" key={t.key}>
        <button className={'tab '+(visible(t.key)?'active':'')} onClick={()=>{activate(t.key);setSplit(false)}}>
          <t.icon/>{t.label}</button>
        {t===placeholder && <button className="icon" aria-label="关闭标签页" onClick={()=>close(t.key)}><X size={14}/></button>}
      </div>)}
      <button className="icon" title="新建标签页" aria-label="新建标签页" onClick={()=>open(placeholder)}><Plus size={18}/></button>
      <span className="push"/>
      {wide && <button className="icon" aria-label="分屏" title="分屏" onClick={()=>{
        setSplit(!divided);
      }}><Columns2/></button>}
      <button className="icon desktop" aria-label="收起右栏" title="收起右栏" onClick={onHide}><PanelRight/></button>
    </header>
    <div id="panes" style={{gridTemplateColumns:divided?'1.25fr 1fr':'minmax(0,1fr)'}}>
      {tabs.map(t=><div key={t.key} className="column pane" hidden={!visible(t.key)}>
        <t.content {...props}/>
      </div>)}
    </div>
  </section>;
}
