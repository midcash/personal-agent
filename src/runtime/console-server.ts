import {parseArgs} from 'node:util';
import {join} from 'node:path';
import {existsSync} from 'node:fs';
import serve from '@fastify/static';
import {loadEnv} from '../core/env.ts';
import {createConsole} from './console/routes.ts';

const {values} = parseArgs({options: {port: {type: 'string', default: '8765'}, dev: {type: 'boolean'}}});
loadEnv();
const app = createConsole({env: process.env, diagnostics: !!values.dev, log: entry => console.log(JSON.stringify(entry))});
const root = join(import.meta.dirname, '../web/dist');
if (existsSync(root)) await app.register(serve, {root});
const address = await app.listen({host: '127.0.0.1', port: Number(values.port)});
console.log('ChronoMind Console  ' + address);
const stop = async () => { await app.close(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
