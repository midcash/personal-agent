import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {
  Harness,
  createRegistry,
  type ModelRef,
  type Storage,
} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {currentTimeMs, setNowProvider} from '../core/calendar-time.ts';
import type {DurableRuntimeAdapter} from '../core/ports.ts';
import type {HostOptions} from '../core/env.ts';
import {configureModels, type ConfiguredModels} from '../adapters/models.ts';
import {openControlPlaneStore, type ControlPlaneStore} from '../adapters/sqlite-store.ts';
import {createTelemetry, type TelemetryRuntime} from '../adapters/telemetry.ts';
import {createFoundationExtension} from '../control-plane/foundation-agent.ts';

export class LocalSqliteRuntimeAdapter implements DurableRuntimeAdapter {
  readonly kind = 'local-sqlite' as const;
  private readonly sessionDbPath: string;
  private storage?: Storage;

  constructor(sessionDbPath: string) {
    this.sessionDbPath = sessionDbPath;
  }

  async openStorage(): Promise<Storage> {
    if (!this.storage) {
      this.storage = await openNodeSqliteStorage(this.sessionDbPath);
    }
    return this.storage;
  }

  async close(): Promise<void> {
    this.storage = undefined;
  }
}

/**
 * Cloud-ready contract placeholder ensuring business logic never imports SQLite directly.
 * Actual Cloudflare Durable Objects binding plugs in here without touching control-plane code.
 */
export class CloudflareDoRuntimeAdapter implements DurableRuntimeAdapter {
  readonly kind = 'cloudflare-do' as const;

  async openStorage(): Promise<Storage> {
    throw new Error('CloudflareDoRuntimeAdapter requires a Cloudflare Durable Object SQLite binding');
  }

  async close(): Promise<void> {}
}

export interface ChronoMindHost {
  readonly dataDir: string;
  readonly mode: HostOptions['mode'];
  readonly harness: Harness;
  readonly store: ControlPlaneStore;
  readonly telemetry: TelemetryRuntime;
  readonly models: ConfiguredModels;
  readonly fastModel: ModelRef;
  readonly strongModel: ModelRef;
  readonly counts: {model: number; tool: number};
  close(): Promise<void>;
}

export interface StartHostDeps {
  readonly env?: Record<string, string | undefined>;
  readonly telemetryMode?: 'auto' | 'memory' | 'noop';
  readonly blockNetworkInOffline?: boolean;
}

function acquireExclusiveHostLock(lockPath: string): DatabaseSync {
  // OS-level EXCLUSIVE transaction stays uncommitted until process exit or SIGKILL,
  // avoiding stale pid files and preventing two hosts from sharing one SQLite store.
  const lockDb = new DatabaseSync(lockPath);
  try {
    lockDb.exec('PRAGMA locking_mode=EXCLUSIVE');
    lockDb.exec('PRAGMA busy_timeout=0');
    lockDb.exec('BEGIN EXCLUSIVE');
    lockDb.exec('CREATE TABLE IF NOT EXISTS host (pid INTEGER NOT NULL, started_at TEXT NOT NULL)');
    lockDb.exec('DELETE FROM host');
    lockDb.prepare('INSERT INTO host (pid, started_at) VALUES (?, ?)').run(process.pid, new Date().toISOString());
    return lockDb;
  } catch (error) {
    lockDb.close();
    if (error instanceof Error && 'errcode' in error && (error.errcode === 5 || error.errcode === 6)) {
      throw new Error('Store is already in use: ' + error.message);
    }
    throw error;
  }
}

export async function startChronoMindHost(
  options: HostOptions,
  deps: StartHostDeps = {},
): Promise<ChronoMindHost> {
  const env = deps.env ?? process.env;
  const offline = options.mode === 'offline';

  if (options.nowFile !== undefined) {
    const source = fs.existsSync(options.nowFile)
      ? fs.readFileSync(options.nowFile, 'utf8').trim()
      : options.nowFile;
    const fixed = Date.parse(source);
    if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(source) || !Number.isFinite(fixed)) {
      throw new Error('Invalid --now-file: expected an ISO timestamp with Z or an explicit offset');
    }
    setNowProvider(() => fixed);
  }

  if (!offline && !env.DEEPSEEK_API_KEY) {
    throw new Error('Missing DEEPSEEK_API_KEY');
  }

  if (offline && deps.blockNetworkInOffline) {
    const deny = () => {
      throw new Error('Offline mode blocks outbound network');
    };
    globalThis.fetch = deny;
    net.Socket.prototype.connect = deny;
    syncBuiltinESMExports();
  }

  const dataDir = path.resolve(options.data ?? `.chronomind/${options.mode}`);
  fs.mkdirSync(dataDir, {recursive: true});

  const lockDb = acquireExclusiveHostLock(path.join(dataDir, 'host.lock.sqlite'));
  const store = openControlPlaneStore(path.join(dataDir, 'control-plane.sqlite'), {now: currentTimeMs});

  try {
    const storedMode = store.getMeta('mode');
    if (storedMode && storedMode !== options.mode) {
      throw new Error(
        'Cannot mix offline and real-model mode in the same --data directory; use a separate --data directory',
      );
    }
    store.setMeta('mode', options.mode);

    const counts = {model: 0, tool: 0};
    const configuredModels = configureModels(offline, () => {
      counts.model++;
    }, env);

    const telemetry = createTelemetry({
      mode: deps.telemetryMode ?? (offline ? 'noop' : 'auto'),
      env,
    });

    const extension = createFoundationExtension(
      () => {
        counts.tool++;
      },
      {offline},
    );
    const registry = createRegistry();
    registry.install(extension);

    const runtimeAdapter = new LocalSqliteRuntimeAdapter(path.join(dataDir, 'session.sqlite'));
    const storage = await runtimeAdapter.openStorage();
    const harness = await Harness.open(
      storage,
      {
        models: configuredModels.models,
        registry,
        settings: {retry: {maxRetries: 0}, toolExecution: 'sequential'},
      },
      ctx,
    );

    let closed = false;
    return {
      dataDir,
      mode: options.mode,
      harness,
      store,
      telemetry,
      models: configuredModels,
      fastModel: configuredModels.fastModel,
      strongModel: configuredModels.strongModel,
      counts,
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        await harness.close(ctx);
        await runtimeAdapter.close();
        await telemetry.shutdown();
        store.close();
        lockDb.close();
      },
    };
  } catch (error) {
    store.close();
    lockDb.close();
    throw error;
  }
}
