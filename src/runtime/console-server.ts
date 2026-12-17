import {parseArgs} from 'node:util';
import {join} from 'node:path';
import {existsSync} from 'node:fs';
import serve from '@fastify/static';
import {resolveOtlpConfig} from '../adapters/telemetry.ts';
import {loadEnv} from '../core/env.ts';
import {createConsole} from './console/routes.ts';

const {values} = parseArgs({options: {
  data: {type: 'string', default: '.chronomind/console'}, port: {type: 'string', default: '8765'}, dev: {type: 'boolean'}, otlp: {type: 'boolean'},
}});
loadEnv();
if (values.otlp && !resolveOtlpConfig().enabled) throw new Error('请先配置 OTLP 接收端或 Langfuse 凭证。');
const app = createConsole({
  env: process.env, development: !!values.dev, dataDir: values.data, diagnostics: !!values.dev, exportTraces: !!values.otlp,
  log: entry => console.log(JSON.stringify({at:new Date().toISOString(), ...entry})),
});
const root = join(import.meta.dirname, '../web/dist');
if (existsSync(root)) await app.register(serve, {root});
const address = await app.listen({host: '127.0.0.1', port: Number(values.port)});
console.log('ChronoMind Console  ' + address);
const stop = async () => { await app.close(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
