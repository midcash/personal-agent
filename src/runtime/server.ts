import net from 'node:net';
import {loadEnv, parseHostOptions} from '../core/env.ts';
import {startChronoMindHost} from './host.ts';

async function main(): Promise<void> {
  const options = parseHostOptions();
  if (process.argv.slice(2).some(arg => arg === '--port' || arg.startsWith('--port='))) {
    console.warn('--port is ignored by the one-shot host check. No HTTP listener is started.');
  }
  if (options.mode === 'offline') {
    // Only the dedicated CLI owns the entire process. Embedded hosts share it.
    const deny = () => {
      throw new Error('Offline mode blocks outbound network');
    };
    globalThis.fetch = deny;
    net.Socket.prototype.connect = deny;
  } else {
    loadEnv();
  }

  const host = await startChronoMindHost(options, {
    blockNetworkInOffline: options.mode === 'offline',
  });

  try {
    console.log(JSON.stringify({
      event: 'chronomind.host.started',
      mode: host.mode,
      dataDir: host.dataDir,
      fastModel: `${host.fastModel.provider}/${host.fastModel.modelId}`,
      strongModel: `${host.strongModel.provider}/${host.strongModel.modelId}`,
      telemetryMode: host.telemetry.mode,
      telemetryBackend: host.telemetry.backend,
    }));
  } finally {
    await host.close();
  }
  console.log(JSON.stringify({event: 'chronomind.host.stopped'}));
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({
    event: 'chronomind.host.failed',
    message: error instanceof Error ? error.message : 'Host check failed',
  }));
  process.exitCode = 1;
});
