import {existsSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import serve from '@fastify/static';
import {resolveOtlpConfig} from '../adapters/telemetry.ts';
import {loadEnv} from '../core/env.ts';
import {createConsole} from './console/routes.ts';

const {values} = parseArgs({
  options: {
    port: {type: 'string', default: '8765'},
    dev: {type: 'boolean'},
    data: {type: 'string'},
    otlp: {type: 'boolean'},
  },
});
loadEnv();
if (values.otlp && !resolveOtlpConfig().enabled) throw new Error('请先配置 OTLP 接收端或 Langfuse 凭证。');

const mode = values.dev ? 'dev' : 'personal';
const dataDir = resolve(values.data ?? '.chronomind/console', mode);

const app = createConsole({
  env: process.env,
  mode,
  dataDir,
  diagnostics: !!values.dev,
  exportTraces: !!values.otlp,
  log: entry => console.log(JSON.stringify({at: new Date().toISOString(), ...entry})),
});
const root = join(import.meta.dirname, '../web/dist');
if (existsSync(root)) await app.register(serve, {root});
const address = await app.listen({host: '127.0.0.1', port: Number(values.port)});
console.log(`ChronoMind Console (${mode})  ${address}  data=${dataDir}`);
const stop = async () => {
  await app.close();
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
