import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, onTestFinished} from 'vitest';
import type {SessionState, Summary} from '../src/core/console-contracts.ts';
import type {TurnInput} from '../src/core/turn-intent.ts';
import {createConsole} from '../src/runtime/console/routes.ts';

/** The offline model's structured reading of the next message. Scripted per turn, never derived from its text. */
export type Reading = object | ((input: TurnInput) => object);
export const taskRef = (input: TurnInput, title: string) => input.tasks.find(t => t.title === title)!.ref;
export const eventRef = (input: TurnInput, title: string) => input.events.find(e => e.title === title)!.ref;

export function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(),'cm-restart-'));
  let next: Reading | undefined;
  const start = (development: boolean) => createConsole({
    development, dataDir, diagnostics:development, log:()=>{},
    intents: input => {
      const reading = next;
      next = undefined;
      return typeof reading === 'function' ? reading(input) : reading;
    },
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
    dataDir, send, list:()=>send<Summary[]>(''), read:(reading?: Reading)=>{ next = reading; },
    restart:async (development=true)=>{await app.close(); app=start(development); await app.ready();},
  };
}


export const at=(time:string)=>'2026-12-15T'+time+':00+08:00';
export async function day() {
  const f=fixture();
  const path='/'+(await f.send('',{})).id;
  const post=(suffix:string,payload:object)=>f.send(path+suffix,payload);
  const say=(text:string, reading?:Reading, eventId=randomUUID())=>{
    f.read(reading);
    return post('/messages',{text,eventId});
  };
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
