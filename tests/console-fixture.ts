import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, onTestFinished} from 'vitest';
import type {SessionState, Summary} from '../src/core/console-contracts.ts';
import {createConsole} from '../src/runtime/console/routes.ts';

export function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(),'cm-restart-'));
  const start = (development: boolean) => createConsole({
    development, dataDir, diagnostics:development, log:()=>{},
    env:development ? {} : {DEEPSEEK_API_KEY:'test-no-network',DEEPSEEK_BASE_URL:'http://127.0.0.1:1'},
  });
  let app = start(true);
  onTestFinished(async () => {
    await app.close();
    rmSync(dataDir,{recursive:true,force:true});
  });
  async function send<T=SessionState>(suffix:string, payload?:object, method:'GET'|'POST'|'PATCH'=payload?'POST':'GET', status=200) {
    const response = await app.inject({url:'/api/console/sessions'+suffix,method,payload});
    expect(response.statusCode,response.body).toBe(status);
    return response.json<T>();
  }
  return {
    dataDir, send, list:()=>send<Summary[]>(''),
    restart:async (development=true)=>{await app.close(); app=start(development); await app.ready();},
  };
}


export const at=(time:string)=>'2026-12-15T'+time+':00+08:00';
export async function day() {
  const f=fixture();
  const path='/'+(await f.send('',{})).id;
  const post=(suffix:string,payload:object)=>f.send(path+suffix,payload);
  const say=(text:string)=>post('/messages',{text,eventId:randomUUID()});
  const advance=(change:string)=>f.send(path+'/clock',{change},'PATCH');
  const decide=(id:string,action='confirm',eventId=randomUUID())=>post('/adjustments',{eventId,id,action});
  const add=(title:string,a:string,b:string,extra:object={})=>post('/calendar/events',{
    requestId:randomUUID(),action:'save',title,start:at(a),end:at(b),...extra,
  });
  await advance(at('09:00'));
  await f.send(path+'/preferences',{quietHours:{start:'23:00',end:'08:30'},dailyCapMinutes:210,
    slotMaxMinutes:75,bufferMinutes:15,notes:[]},'PATCH');
  return {...f,post,say,advance,decide,add,path};
}
