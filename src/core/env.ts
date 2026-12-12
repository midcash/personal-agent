import fs from 'node:fs';
import {parseArgs} from 'node:util';
import {z} from 'zod';

export const ALLOWED_ENV_KEYS = new Set([
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_MODEL',
  'DEEPSEEK_FAST_MODEL',
  'DEEPSEEK_STRONG_MODEL',
  'DEEPSEEK_BASE_URL',
  'TAVILY_API_KEY',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'LANGFUSE_SECRET_KEY',
  'LANGFUSE_PROJECT_ID',
  'LANGFUSE_PUBLIC_KEY',
  'FEISHU_APP_ID',
  'FEISHU_APP_SECRET',
  'FEISHU_STUDY_CALENDAR_ID',
  'NOTION_API_KEY',
  'NOTION_TO_LEARN_DB_ID',
  'NOTION_MASTERED_DB_ID',
]);

export const HostModeSchema = z.enum(['offline', 'deepseek']);
export type HostMode = z.infer<typeof HostModeSchema>;

export const HostOptionsSchema = z.object({
  mode: HostModeSchema,
  data: z.string().trim().min(1).optional(),
  port: z.number().int().min(0).max(65535),
  nowFile: z.string().min(1).optional(),
});

export type HostOptions = z.infer<typeof HostOptionsSchema>;

/** Parse and validate server CLI flags without touching the environment. */
export function parseHostOptions(argv: readonly string[] = process.argv.slice(2)): HostOptions {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        mode: {type: 'string', default: 'offline'},
        data: {type: 'string'},
        port: {type: 'string', default: '8765'},
        'now-file': {type: 'string'},
      },
    });
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' &&
      error.message.startsWith("Option '--port' argument is ambiguous.")
    ) {
      throw new Error('Invalid port');
    }
    throw error;
  }

  const {values} = parsed;
  if (values.mode !== 'offline' && values.mode !== 'deepseek') {
    throw new Error('mode must be offline or deepseek');
  }
  if (!/^\d+$/.test(values.port)) throw new Error('Invalid port');
  const port = Number(values.port);
  if (port > 65535) throw new Error('Invalid port');
  if (values.data !== undefined && !values.data.trim()) throw new Error('Invalid data directory');

  return HostOptionsSchema.parse({
    mode: values.mode,
    data: values.data,
    port,
    nowFile: values['now-file'],
  });
}

/** Literal .env loader: no shell expansion, execution, or logging. */
export function loadEnv(
  filePath = '.env',
  env: Record<string, string | undefined> = process.env,
): void {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return;
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const eq = line.indexOf('=');
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      value[0] === value[value.length - 1] &&
      (value[0] === "'" || value[0] === '"')
    ) {
      value = value.slice(1, -1);
    }
    if (ALLOWED_ENV_KEYS.has(key) && value && env[key] === undefined) {
      env[key] = value;
    }
  }
}
