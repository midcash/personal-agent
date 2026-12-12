import {loadEnv, parseHostOptions} from '../core/env.ts';
import {startChronoMindHost} from './host.ts';

async function main(): Promise<void> {
  const options = parseHostOptions();
  if (options.mode !== 'offline') {
    loadEnv();
  }

  const host = await startChronoMindHost(options, {
    blockNetworkInOffline: options.mode === 'offline',
  });

  console.log(
    JSON.stringify({
      event: 'chronomind.host.started',
      mode: host.mode,
      dataDir: host.dataDir,
      fastModel: `${host.fastModel.provider}/${host.fastModel.modelId}`,
      strongModel: `${host.strongModel.provider}/${host.strongModel.modelId}`,
      telemetryMode: host.telemetry.mode,
      telemetryBackend: host.telemetry.backend,
    }),
  );

  const shutdown = async () => {
    await host.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

void main();
