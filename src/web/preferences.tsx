import {useEffect, useState} from 'react';
import {ArrowLeft, Check, Sun} from 'lucide-react';

export function useAppearance() {
  const [theme,setTheme] = useState(localStorage.getItem('theme') ?? 'auto');
  useEffect(()=>{
    const media=matchMedia('(prefers-color-scheme: dark)');
    const paint=()=>document.documentElement.classList.toggle('dark',theme==='dark'||theme==='auto'&&media.matches);
    paint();
    localStorage.setItem('theme',theme);
    media.addEventListener('change',paint);
    return ()=>media.removeEventListener('change',paint);
  },[theme]);
  return [theme,setTheme] as const;
}
export function Preferences({theme,setTheme,back}:{theme:string;setTheme:(v:string)=>void;back:()=>void}) {
  return <section id="settings">
    <nav><button className="back" onClick={back}><ArrowLeft/>返回</button><h2>设置</h2>
      <button className="active"><Sun/>外观</button></nav>
    <div className="scroll"><article><h1>外观</h1><p>仅在当前浏览器中生效</p>
      <h2 className="section">配色方案</h2><div className="choices">
        {[['auto','跟随系统'],['light','浅色'],['dark','深色']].map(([key,label])=>
          <button key={key} className={theme===key?'active':''} onClick={()=>setTheme(key)}>
            <span className="scene"><span className={'mini '+(key==='dark'?'night':'')}><i/></span>
              {key==='auto'&&<span className="mini night half"><i/></span>}
              {theme===key&&<span className="checked"><Check size={13}/></span>}</span>{label}
          </button>)}</div>
    </article></div>
  </section>;
}
