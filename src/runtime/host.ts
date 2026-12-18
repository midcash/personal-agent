import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {
  Harness,
  createRegistry,
  type ModelRef,
  type Storage,
  type Wake,
} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {currentTimeMs, instant} from '../core/calendar-time.ts';
import type {DurableRuntimeAdapter} from '../core/ports.ts';
import type {HostOptions} from '../core/env.ts';
import {configureModels, type ConfiguredModels, type ModelOptions} from '../adapters/models.ts';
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

type CloudflareDoBinding = Required<Omit<DurableRuntimeAdapter, 'kind'>>;

/** The binding owns the platform alarm. The control-plane store is still local. */
export class CloudflareDoRuntimeAdapter implements DurableRuntimeAdapter {
  readonly kind = 'cloudflare-do' as const;
  private readonly binding?: CloudflareDoBinding;

  constructor(binding?: CloudflareDoBinding) {
    this.binding = binding;
  }

  async openStorage(): Promise<Storage> {
    if (!this.binding) throw new Error('CloudflareDoRuntimeAdapter requires a Cloudflare Durable Object SQLite binding');
    return this.binding.openStorage();
  }

  onWake(wake: Wake): void {
    this.binding?.onWake(wake);
  }

  async close(): Promise<void> {
    await this.binding?.close();
  }
}

export interface ChronoMindHost {
  readonly now: () => number;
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
  readonly now?: () => number;
  readonly modelOptions?: ModelOptions;
  readonly runtimeAdapter?: DurableRuntimeAdapter;
  readonly env?: Record<string, string | undefined>;
  readonly telemetryMode?: 'auto' | 'memory' | 'noop';
  /** Keep this offline host's telemetry local even if auto export is requested. */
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
      throw new Error('Store is already in use: ' + error.message, {cause: error});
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

  let now = deps.now ?? currentTimeMs;
  if (options.nowFile !== undefined) {
    const source = fs.existsSync(options.nowFile)
      ? fs.readFileSync(options.nowFile, 'utf8').trim()
      : options.nowFile;
    try {
      const fixed = instant(source);
      now = () => fixed;
    } catch (cause) {
      throw new Error('Invalid --now-file: expected an ISO timestamp with Z or an explicit offset', {cause});
    }
  }

  if (!offline && !env.DEEPSEEK_API_KEY) {
    throw new Error('Missing DEEPSEEK_API_KEY');
  }

  const dataDir = path.resolve(options.data ?? `.chronomind/${options.mode}`);
  fs.mkdirSync(dataDir, {recursive: true});

  const lockDb = acquireExclusiveHostLock(path.join(dataDir, 'host.lock.sqlite'));
  // Register each resource immediately. Even a failing disposer must not strand the lock.
  const cleanup: Array<() => void | Promise<void>> = [() => lockDb.close()];
  async function release() {
    const errors: unknown[] = [];
    for (const dispose of cleanup.reverse()) {
      try {
        await dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Host cleanup failed');
  }

  try {
    const store = openControlPlaneStore(path.join(dataDir, 'control-plane.sqlite'), {now});
    cleanup.push(() => store.close());
    const storedMode = store.getMeta('mode');
    if (storedMode && storedMode !== options.mode) {
      throw new Error(
        'Cannot mix offline and real-model mode in the same --data directory; use a separate --data directory',
      );
    }
    const counts = {model: 0, tool: 0};
    const requested = deps.telemetryMode ?? (offline ? 'noop' : 'auto');
    const telemetry = createTelemetry({
      mode: offline && deps.blockNetworkInOffline && requested === 'auto' ? 'noop' : requested,
      env,
    });
    cleanup.push(() => telemetry.shutdown());
    const tracer = telemetry.mode === 'noop' ? undefined : telemetry.tracer;
    const configuredModels = configureModels(offline, () => {
      counts.model++;
    }, env, tracer, deps.modelOptions);

    const extension = createFoundationExtension(
      () => {
        counts.tool++;
      },
      {offline, now, tracer},
    );
    const registry = createRegistry();
    registry.install(extension);

    const runtimeAdapter: DurableRuntimeAdapter =
      deps.runtimeAdapter ?? new LocalSqliteRuntimeAdapter(path.join(dataDir, 'session.sqlite'));
    cleanup.push(() => runtimeAdapter.close());
    const storage = await runtimeAdapter.openStorage();
    const harness = await Harness.open(
      storage,
      {
        models: configuredModels.models,
        registry,
        now,
        onWake: runtimeAdapter.onWake?.bind(runtimeAdapter),
        settings: {retry: {maxRetries: 0}, toolExecution: 'sequential'},
      },
      ctx,
    );

    cleanup.push(() => harness.close(ctx));
    // Bind a fresh directory only after the harness is ready and can be released on failure.
    if (!storedMode) store.setMeta('mode', options.mode);
    let closing: Promise<void> | undefined;
    return {
      now,
      dataDir,
      mode: options.mode,
      harness,
      store,
      telemetry,
      models: configuredModels,
      fastModel: configuredModels.fastModel,
      strongModel: configuredModels.strongModel,
      counts,
      close() {
        return closing ??= release();
      },
    };
  } catch (error) {
    try {
      await release();
    } catch (cleanupError) {
      // eslint-disable-next-line preserve-caught-error -- The startup failure is the cause; the cleanup failure stays in the aggregate.
      throw new AggregateError([error, cleanupError], 'Host startup failed: ' + String(error), {cause: error});
    }
    throw error;
  }
}
