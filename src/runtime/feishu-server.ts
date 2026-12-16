import {parseArgs} from 'node:util';
import {feishuConfig, loadEnv} from '../core/env.ts';
import {feishuClient, feishuReplies, listenFeishu, openPlanningCalendar} from '../adapters/feishu.ts';
import {createPlanningSession} from '../control-plane/planning-session.ts';
import {startChronoMindHost} from './host.ts';

async function main() {
  const {values} = parseArgs({options: {data: {type: 'string', default: '.chronomind/feishu'}}});
  if (!values.data.trim()) throw new Error('Invalid data directory');
  loadEnv();
  const config = feishuConfig(process.env);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const host = await startChronoMindHost({mode: 'deepseek', port: 0, data: values.data},
    {modelOptions: {boundedPlanning: true}, telemetryMode: 'memory'});
  try {
    const client = feishuClient(config);
    const calendar = await openPlanningCalendar(client, config.owner, config.calendarId);
    const session = createPlanningSession({...host, calendar, owner: config.owner, messaging: feishuReplies(client, config.owner)});
    try {
      await listenFeishu(config, event => {
        if (controller.signal.aborted) return;
        void session.receive(event).catch(() => console.error('chronomind.feishu.delivery_failed'));
      }, controller.signal, () => console.log('chronomind.feishu.connected'));
    } finally {
      controller.abort();
      await session.idle();
    }
  } finally {
    await host.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    console.log(JSON.stringify({event: 'chronomind.feishu.stopped', model: host.fastModel.modelId, calls: host.counts.model}));
  }
}

main().catch((error: unknown) => {
  // SDK exceptions can contain request headers and private chat bodies.
  const code = (error as {response?: {data?: {code?: unknown}}})?.response?.data?.code;
  console.error(code === 99991672
    ? 'chronomind.feishu.failed 99991672 — 请检查飞书应用身份的日历信息读取权限及生效版本。'
    : 'chronomind.feishu.failed — 检查配置、网络、目录锁及专属共享日历权限。');
  process.exitCode = 1;
});
