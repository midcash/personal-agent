import type {SessionState} from '../core/console-contracts.ts';

export async function request<T>(path: string, payload?: object, method = payload ? 'POST' : 'GET'): Promise<T> {
  const response = await fetch('/api/console' + path, {
    method, body: payload && JSON.stringify(payload),
    headers: payload ? {'Content-Type': 'application/json'} : {},
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '请检查 Console 服务');
  return data;
}

export type Mutate = (route: string, payload: object, method?: 'PATCH' | 'POST',
  onError?: (message:string)=>void) => Promise<SessionState | undefined>;
export const previewId = (id:string,index:number) => 'adjustment-'+id+'-'+index;
export const dateOf = (iso: string) => iso.slice(0, 10);
export const hm = (iso: string) => iso.slice(11, 16);
export const short = (iso: string) => iso.slice(5, 10).replace('-', '/');
export const weekday = (date: string) => '周' + '日一二三四五六'[new Date(dateOf(date)).getUTCDay()];
