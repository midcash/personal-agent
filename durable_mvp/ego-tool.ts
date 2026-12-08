import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import dns from 'node:dns';
import {isIP} from 'node:net';
import {Type} from '@earendil-works/pi-ai';
import {defineTool} from '@earendil-works/pi-durable';
import {
  BLOCKED_HOSTNAMES,
  BLOCKED_HOST_SUFFIXES,
  CLOUD_METADATA_HOSTNAMES,
  isBlockedIp,
} from './web-tools.ts';

export const EGO_ALLOWED_ACTIONS = [
  'open',
  'snapshot',
  'read_text',
  'click',
  'fill',
  'press',
  'scroll',
  'tabs',
  'hand_off',
  'close',
] as const;

export type EgoAction = (typeof EGO_ALLOWED_ACTIONS)[number];
export type EgoSnapshotScope = 'viewport' | 'full_page' | 'subtree';
export type EgoScrollDirection = 'down' | 'up';

export const DEFAULT_EGO_TIMEOUT_MS = 30_000;
export const MIN_EGO_TIMEOUT_MS = 1_000;
export const MAX_EGO_TIMEOUT_MS = 60_000;
export const DEFAULT_EGO_MAX_CHARS = 8_000;
export const MIN_EGO_MAX_CHARS = 200;
export const MAX_EGO_MAX_CHARS = 20_000;
const MAX_RAW_STREAM_BYTES = 512 * 1024;
const MAX_URL_LENGTH = 2_048;
const MAX_SELECTOR_LENGTH = 500;
const MAX_TEXT_LENGTH = 4_000;
const MAX_GOAL_LENGTH = 120;
const MAX_LABEL_LENGTH = 80;
const MAX_KEEP_PAGES = 20;
const MAX_OFFSET = 500_000;
const DEFAULT_SCROLL_AMOUNT = 600;
const MIN_SCROLL_AMOUNT = 100;
const MAX_SCROLL_AMOUNT = 5_000;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const PAGE_LABEL_RE = /^p[1-9]\d{0,3}$/;
const SUBTREE_ROOT_RE = /^(?:@\d{1,6}|ref=\d{1,6})$/;
const KEY_RE = /^[A-Za-z0-9_+.-]{1,40}$/;
const SERVER_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DISALLOWED_INPUT_KEYS = new Set(['command', 'cmd', 'script', 'code', 'eval', 'args', 'argv', 'flags', 'shell']);

export const WEB_AND_EGO_PROMPT_GUIDANCE =
  '联网信息获取遵循三级递进策略：' +
  '1) 先用 web_search 搜索公开网页以定位相关链接；' +
  '2) 再用 web_fetch 抓取并阅读公开静态网页正文；' +
  '3) 仅当 web_fetch 失败（如 401/403/429、反爬拦截、空白或需 JS 渲染的 SPA）、需要登录态/个人浏览器上下文，或必须点击/输入/翻页交互时，才降级调用 ego_browser。' +
  '使用 ego_browser 时：严格按动作白名单分步操作，复用同一 spaceId；遇到需要用户手动登录、验证码/人机验证或二次验证时，禁止尝试绕过，必须调用 ego_browser(action="hand_off") 交由用户在 Ego Lite 浏览器中完成，待用户确认后再用同一 spaceId 继续；任务完成后调用 ego_browser(action="close") 清理任务空间（除非用户明确要求保留页面）。' +
  '严禁编造搜索结果、网页正文、链接或页面状态，只陈述工具实际返回的内容。';

export interface EgoProcessRequest {
  readonly executable: string;
  readonly args: readonly string[];
  readonly stdin: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface EgoProcessResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
  readonly aborted?: boolean;
  readonly spawnErrorCode?: string;
  readonly spawnErrorMessage?: string;
}

export type EgoProcessRunner = (request: EgoProcessRequest) => Promise<EgoProcessResult>;

export interface EgoLookupAddress {
  readonly address: string;
  readonly family: number;
}

export type EgoLookupFn = (
  hostname: string,
  options: {all: true; verbatim: true},
) => Promise<readonly EgoLookupAddress[]>;

export interface EgoToolDeps {
  readonly executable?: string;
  readonly serverName?: string;
  readonly offline?: boolean;
  readonly allowPrivateUrls?: boolean;
  readonly defaultTimeoutMs?: number;
  readonly maxOutputChars?: number;
  readonly runner?: EgoProcessRunner;
  readonly lookup?: EgoLookupFn;
}

export interface ValidatedEgoInput {
  readonly action: EgoAction;
  readonly spaceId?: number;
  readonly page?: string;
  readonly url?: string;
  readonly goal?: string;
  readonly newTab?: boolean;
  readonly scope?: EgoSnapshotScope;
  readonly root?: string;
  readonly selector?: string;
  readonly text?: string;
  readonly submit?: boolean;
  readonly key?: string;
  readonly label?: string;
  readonly direction?: EgoScrollDirection;
  readonly amount?: number;
  readonly keep?: readonly string[];
  readonly snapshotAfter?: boolean;
  readonly allowPrivateUrls: boolean;
  readonly offset: number;
  readonly maxChars: number;
  readonly timeoutMs: number;
}

interface ParsedScriptPayload {
  readonly ok: boolean;
  readonly error?: string;
  readonly code?: string;
  readonly spaceId?: number;
  readonly page?: string;
  readonly url?: string;
  readonly title?: string;
  readonly content?: string;
  readonly totalChars?: number;
  readonly offset?: number;
  readonly data?: Record<string, unknown>;
}

const egoBrowserParameters = Type.Object({
  action: Type.Union([
    Type.Literal('open'),
    Type.Literal('snapshot'),
    Type.Literal('read_text'),
    Type.Literal('click'),
    Type.Literal('fill'),
    Type.Literal('press'),
    Type.Literal('scroll'),
    Type.Literal('tabs'),
    Type.Literal('hand_off'),
    Type.Literal('close'),
  ]),
  spaceId: Type.Optional(Type.Integer({minimum: 1})),
  page: Type.Optional(Type.String({maxLength: 8})),
  url: Type.Optional(Type.String({maxLength: MAX_URL_LENGTH})),
  goal: Type.Optional(Type.String({maxLength: MAX_GOAL_LENGTH})),
  newTab: Type.Optional(Type.Boolean()),
  scope: Type.Optional(Type.Union([Type.Literal('viewport'), Type.Literal('full_page'), Type.Literal('subtree')])),
  root: Type.Optional(Type.String({maxLength: 16})),
  selector: Type.Optional(Type.String({maxLength: MAX_SELECTOR_LENGTH})),
  text: Type.Optional(Type.String({maxLength: MAX_TEXT_LENGTH})),
  submit: Type.Optional(Type.Boolean()),
  key: Type.Optional(Type.String({maxLength: 40})),
  label: Type.Optional(Type.String({maxLength: MAX_LABEL_LENGTH})),
  direction: Type.Optional(Type.Union([Type.Literal('down'), Type.Literal('up')])),
  amount: Type.Optional(Type.Integer({minimum: MIN_SCROLL_AMOUNT, maximum: MAX_SCROLL_AMOUNT})),
  keep: Type.Optional(Type.Array(Type.String({maxLength: 8}), {maxItems: MAX_KEEP_PAGES})),
  snapshotAfter: Type.Optional(Type.Boolean()),
  offset: Type.Optional(Type.Integer({minimum: 0, maximum: MAX_OFFSET})),
  maxChars: Type.Optional(Type.Integer({minimum: MIN_EGO_MAX_CHARS, maximum: MAX_EGO_MAX_CHARS})),
  timeoutMs: Type.Optional(Type.Integer({minimum: MIN_EGO_TIMEOUT_MS, maximum: MAX_EGO_TIMEOUT_MS})),
});

function parseIpv4ForMetadata(ip: string): [number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [(nums[0] << 8) | nums[1], (nums[2] << 8) | nums[3]];
}

function parseIpv6Groups(rawIp: string): number[] | null {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (!ip || ip.includes('%')) return null;

  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const words = parseIpv4ForMetadata(ip.slice(lastColon + 1));
    if (!words) return null;
    ip = `${ip.slice(0, lastColon)}:${words[0].toString(16)}:${words[1].toString(16)}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parseHalf = (segment: string): number[] | null => {
    if (!segment) return [];
    const out: number[] = [];
    for (const part of segment.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };

  const left = parseHalf(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseHalf(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isCloudMetadataIpv4Words(hi: number, lo: number): boolean {
  // 169.254.169.254 (AWS/GCP/Azure IMDS) and 100.100.100.200 (Alibaba Cloud metadata)
  return (hi === 0xa9fe && lo === 0xa9fe) || (hi === 0x6464 && lo === 0x64c8);
}

function isCloudMetadataHost(bare: string): boolean {
  if (
    bare === '169.254.169.254' ||
    bare === '100.100.100.200' ||
    CLOUD_METADATA_HOSTNAMES.has(bare)
  ) {
    return true;
  }
  const g = parseIpv6Groups(bare);
  if (!g) return false;
  // AWS IPv6 IMDS: fd00:ec2::254
  if (
    g[0] === 0xfd00 &&
    g[1] === 0x0ec2 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 0x0254
  ) {
    return true;
  }
  // ::/96 (IPv4-compatible), ::ffff:0:0/96 (IPv4-mapped), ::ffff:0:0:0/96 (IPv4-translated), 64:ff9b::/96 (NAT64)
  if (
    (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0 || g[5] === 0xffff)) ||
    (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) ||
    (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0)
  ) {
    return isCloudMetadataIpv4Words(g[6], g[7]);
  }
  // 2002::/16 (6to4)
  if (g[0] === 0x2002) {
    return isCloudMetadataIpv4Words(g[1], g[2]);
  }
  // 2001:0000::/32 (Teredo: client IPv4 obfuscated via bitwise NOT in g[6..7])
  if (g[0] === 0x2001 && g[1] === 0) {
    return isCloudMetadataIpv4Words(~g[6] & 0xffff, ~g[7] & 0xffff);
  }
  return false;
}

function isDisallowedHost(hostname: string, allowPrivateUrls: boolean): string | null {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!normalized) return 'URL hostname is empty';
  const bare = normalized.startsWith('[') && normalized.endsWith(']') ? normalized.slice(1, -1) : normalized;

  // Cloud metadata endpoints are always blocked even if allowPrivateUrls is set.
  if (isCloudMetadataHost(bare)) {
    return `Blocked cloud metadata host: ${hostname}`;
  }

  if (allowPrivateUrls) return null;

  if (
    BLOCKED_HOSTNAMES.has(bare) ||
    BLOCKED_HOST_SUFFIXES.some(suffix => bare.endsWith(suffix))
  ) {
    return `Blocked local/internal host: ${hostname}`;
  }
  const ipVersion = isIP(bare);
  if (ipVersion !== 0 && isBlockedIp(bare)) {
    return `Blocked private, loopback, or reserved IP address: ${hostname}`;
  }
  return null;
}

export function validateEgoUrl(rawUrl: string, options?: {readonly allowPrivateUrls?: boolean}): string {
  if (typeof rawUrl !== 'string') throw new Error('url must be a string');
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('url must not be empty');
  if (trimmed.length > MAX_URL_LENGTH) {
    throw new Error(`url exceeds maximum length of ${MAX_URL_LENGTH} characters`);
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error('url must not contain control characters');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('url must be a valid absolute http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}"; only http: and https: are allowed`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('url must not embed credentials');
  }
  const hostError = isDisallowedHost(parsed.hostname, options?.allowPrivateUrls === true);
  if (hostError) throw new Error(hostError);
  return parsed.toString();
}

const defaultEgoLookup: EgoLookupFn = async (hostname, options) => {
  return await dns.promises.lookup(hostname, options);
};

export async function validateEgoUrlWithDns(
  rawUrl: string,
  options?: {
    readonly allowPrivateUrls?: boolean;
    readonly lookup?: EgoLookupFn;
  },
): Promise<string> {
  const allowPrivateUrls = options?.allowPrivateUrls === true;
  const normalizedUrl = validateEgoUrl(rawUrl, {allowPrivateUrls});
  const parsed = new URL(normalizedUrl);
  const bareHost = parsed.hostname.trim().toLowerCase().replace(/\.+$/, '');
  const unbracketed = bareHost.startsWith('[') && bareHost.endsWith(']') ? bareHost.slice(1, -1) : bareHost;

  // Literal IP addresses were already checked synchronously by validateEgoUrl.
  if (isIP(unbracketed) !== 0) {
    return normalizedUrl;
  }

  const lookup = options?.lookup ?? defaultEgoLookup;
  let records: readonly EgoLookupAddress[];
  try {
    records = await lookup(unbracketed, {all: true, verbatim: true});
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`DNS lookup failed for host "${parsed.hostname}": ${detail}`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for host "${parsed.hostname}"`);
  }

  for (const record of records) {
    const rawAddr = typeof record?.address === 'string' ? record.address.trim().toLowerCase() : '';
    const addr = rawAddr.startsWith('[') && rawAddr.endsWith(']') ? rawAddr.slice(1, -1) : rawAddr;
    if (!addr || isIP(addr) === 0) {
      throw new Error(`DNS lookup returned invalid IP address for host "${parsed.hostname}"`);
    }
    if (isCloudMetadataHost(addr)) {
      throw new Error(`Blocked cloud metadata IP (${addr}) resolved for host "${parsed.hostname}"`);
    }
    if (!allowPrivateUrls && isBlockedIp(addr)) {
      throw new Error(`Blocked private, loopback, or reserved IP (${addr}) resolved for host "${parsed.hostname}"`);
    }
  }

  return normalizedUrl;
}

function assertPositiveInt(value: unknown, field: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function validatePageLabel(value: unknown, field = 'page'): string {
  if (typeof value !== 'string' || !PAGE_LABEL_RE.test(value)) {
    throw new Error(`${field} must match a managed page label such as "p1"`);
  }
  return value;
}

function validateSelector(value: unknown): string {
  if (typeof value !== 'string') throw new Error('selector must be a string');
  const trimmed = value.trim();
  if (!trimmed) throw new Error('selector must not be empty');
  if (trimmed.length > MAX_SELECTOR_LENGTH) {
    throw new Error(`selector exceeds maximum length of ${MAX_SELECTOR_LENGTH}`);
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error('selector must not contain control characters');
  }
  return trimmed;
}

function validateCleanString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${field} must not be empty`);
  if (trimmed.length > maxLength) throw new Error(`${field} exceeds maximum length of ${maxLength}`);
  if (CONTROL_CHARS_RE.test(trimmed)) throw new Error(`${field} must not contain control characters`);
  return trimmed;
}

export function validateEgoInput(
  rawInput: unknown,
  options?: {
    readonly allowPrivateUrls?: boolean;
    readonly defaultTimeoutMs?: number;
    readonly maxOutputChars?: number;
  },
): ValidatedEgoInput {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new Error('ego_browser arguments must be an object');
  }
  const record = rawInput as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (DISALLOWED_INPUT_KEYS.has(key)) {
      throw new Error(`Disallowed argument "${key}": ego_browser only accepts allowlisted browser actions`);
    }
  }
  const action = record.action;
  if (typeof action !== 'string' || !(EGO_ALLOWED_ACTIONS as readonly string[]).includes(action)) {
    throw new Error(
      `Unsupported ego_browser action "${String(action)}". Allowed actions: ${EGO_ALLOWED_ACTIONS.join(', ')}`,
    );
  }
  const typedAction = action as EgoAction;

  const defaultTimeout = clampInt(
    options?.defaultTimeoutMs ?? DEFAULT_EGO_TIMEOUT_MS,
    MIN_EGO_TIMEOUT_MS,
    MAX_EGO_TIMEOUT_MS,
  );
  const maxAllowedChars = clampInt(
    options?.maxOutputChars ?? DEFAULT_EGO_MAX_CHARS,
    MIN_EGO_MAX_CHARS,
    MAX_EGO_MAX_CHARS,
  );

  const timeoutMs =
    record.timeoutMs === undefined
      ? defaultTimeout
      : assertPositiveInt(record.timeoutMs, 'timeoutMs', MIN_EGO_TIMEOUT_MS, MAX_EGO_TIMEOUT_MS);
  const maxChars =
    record.maxChars === undefined
      ? maxAllowedChars
      : Math.min(maxAllowedChars, assertPositiveInt(record.maxChars, 'maxChars', MIN_EGO_MAX_CHARS, MAX_EGO_MAX_CHARS));
  const offset =
    record.offset === undefined ? 0 : assertPositiveInt(record.offset, 'offset', 0, MAX_OFFSET);

  const spaceId = record.spaceId === undefined ? undefined : assertPositiveInt(record.spaceId, 'spaceId', 1);
  const page = record.page === undefined ? undefined : validatePageLabel(record.page);
  const snapshotAfter = record.snapshotAfter === undefined ? true : Boolean(record.snapshotAfter);
  const allowPrivateUrls = options?.allowPrivateUrls === true;

  const requiresSpaceId = typedAction !== 'open' && typedAction !== 'tabs';
  if (requiresSpaceId && spaceId === undefined) {
    throw new Error(`action "${typedAction}" requires spaceId`);
  }

  switch (typedAction) {
    case 'open': {
      if (record.url === undefined) throw new Error('action "open" requires url');
      const url = validateEgoUrl(record.url as string, {allowPrivateUrls});
      const goal = record.goal === undefined ? undefined : validateCleanString(record.goal, 'goal', MAX_GOAL_LENGTH);
      const newTab = record.newTab === true;
      return {
        action: 'open',
        spaceId,
        page,
        url,
        goal,
        newTab,
        snapshotAfter,
        allowPrivateUrls,
        offset,
        maxChars,
        timeoutMs,
      };
    }
    case 'snapshot': {
      const scope = (record.scope ?? 'viewport') as string;
      if (scope !== 'viewport' && scope !== 'full_page' && scope !== 'subtree') {
        throw new Error('scope must be "viewport", "full_page", or "subtree"');
      }
      let root: string | undefined;
      if (scope === 'subtree') {
        if (typeof record.root !== 'string' || !SUBTREE_ROOT_RE.test(record.root)) {
          throw new Error('scope "subtree" requires a snapshot ref root such as "@12" or "ref=12"');
        }
        root = record.root;
      } else if (record.root !== undefined) {
        throw new Error('root is only valid when scope is "subtree"');
      }
      return {action: 'snapshot', spaceId, page, scope, root, allowPrivateUrls, offset, maxChars, timeoutMs};
    }
    case 'read_text': {
      const selector = record.selector === undefined ? undefined : validateSelector(record.selector);
      return {action: 'read_text', spaceId, page, selector, allowPrivateUrls, offset, maxChars, timeoutMs};
    }
    case 'click': {
      const selector = validateSelector(record.selector);
      const label = record.label === undefined ? undefined : validateCleanString(record.label, 'label', MAX_LABEL_LENGTH);
      return {action: 'click', spaceId, page, selector, label, snapshotAfter, allowPrivateUrls, offset, maxChars, timeoutMs};
    }
    case 'fill': {
      const selector = validateSelector(record.selector);
      if (typeof record.text !== 'string') throw new Error('action "fill" requires text');
      if (record.text.length > MAX_TEXT_LENGTH) {
        throw new Error(`text exceeds maximum length of ${MAX_TEXT_LENGTH}`);
      }
      if (record.text.includes('\u0000')) throw new Error('text must not contain NUL characters');
      const submit = record.submit === true;
      return {
        action: 'fill',
        spaceId,
        page,
        selector,
        text: record.text,
        submit,
        snapshotAfter,
        allowPrivateUrls,
        offset,
        maxChars,
        timeoutMs,
      };
    }
    case 'press': {
      if (typeof record.key !== 'string' || !KEY_RE.test(record.key)) {
        throw new Error('action "press" requires a valid key name such as "Enter", "Escape", or "ControlOrMeta+a"');
      }
      const selector = record.selector === undefined ? undefined : validateSelector(record.selector);
      return {
        action: 'press',
        spaceId,
        page,
        selector,
        key: record.key,
        snapshotAfter,
        allowPrivateUrls,
        offset,
        maxChars,
        timeoutMs,
      };
    }
    case 'scroll': {
      const direction = record.direction ?? 'down';
      if (direction !== 'down' && direction !== 'up') {
        throw new Error('action "scroll" direction must be "down" or "up"');
      }
      const amount =
        record.amount === undefined
          ? DEFAULT_SCROLL_AMOUNT
          : assertPositiveInt(record.amount, 'amount', MIN_SCROLL_AMOUNT, MAX_SCROLL_AMOUNT);
      return {
        action: 'scroll',
        spaceId,
        page,
        direction,
        amount,
        snapshotAfter,
        allowPrivateUrls,
        offset,
        maxChars,
        timeoutMs,
      };
    }
    case 'tabs': {
      return {action: 'tabs', spaceId, allowPrivateUrls, offset, maxChars, timeoutMs};
    }
    case 'hand_off': {
      return {action: 'hand_off', spaceId, allowPrivateUrls, offset, maxChars, timeoutMs};
    }
    case 'close': {
      let keep: string[] = [];
      if (record.keep !== undefined) {
        if (!Array.isArray(record.keep) || record.keep.length > MAX_KEEP_PAGES) {
          throw new Error(`keep must be an array of at most ${MAX_KEEP_PAGES} page labels`);
        }
        keep = record.keep.map((item, idx) => validatePageLabel(item, `keep[${idx}]`));
      }
      return {action: 'close', spaceId, keep, allowPrivateUrls, offset, maxChars, timeoutMs};
    }
  }
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function serializeForScript(value: unknown): string {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function buildEgoScript(input: ValidatedEgoInput, marker: string): string {
  const serializedInput = serializeForScript(input);
  const serializedMarker = serializeForScript(marker);
  const serializedCloudMetadataHostnames = serializeForScript([...CLOUD_METADATA_HOSTNAMES]);
  const serializedBlockedHostnames = serializeForScript([...BLOCKED_HOSTNAMES]);
  const serializedBlockedHostSuffixes = serializeForScript([...BLOCKED_HOST_SUFFIXES]);
  // All model-supplied inputs enter strictly as JSON data in INPUT; never interpolated as code.
  return `const INPUT = ${serializedInput};
const MARKER = ${serializedMarker};
const CLOUD_METADATA_HOSTNAMES = new Set(${serializedCloudMetadataHostnames});
const BLOCKED_HOSTNAMES = new Set(${serializedBlockedHostnames});
const BLOCKED_HOST_SUFFIXES = ${serializedBlockedHostSuffixes};
const dnsPromises = await import('node:dns/promises');
const {isIP: netIsIP} = await import('node:net');

function emit(payload) {
  console.log(MARKER + JSON.stringify(payload));
}

function parseIpv4Octets(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isBlockedIpv4Octets(a, b, c) {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(rawIp) {
  let ip = String(rawIp ?? '').trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (!ip || ip.includes('%')) return null;
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = ip.slice(0, lastColon) + ':' + hi + ':' + lo;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parseHalf = (seg) => {
    if (!seg) return [];
    const out = [];
    for (const part of seg.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };
  const left = parseHalf(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseHalf(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isCloudMetadataWords(hi, lo) {
  return (hi === 0xa9fe && lo === 0xa9fe) || (hi === 0x6464 && lo === 0x64c8);
}

function isCloudMetadataHost(bare) {
  if (
    bare === '169.254.169.254' ||
    bare === '100.100.100.200' ||
    CLOUD_METADATA_HOSTNAMES.has(bare)
  ) {
    return true;
  }
  const g = parseIpv6Groups(bare);
  if (!g) return false;
  if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254) {
    return true;
  }
  if (
    (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0 || g[5] === 0xffff)) ||
    (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) ||
    (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0)
  ) {
    return isCloudMetadataWords(g[6], g[7]);
  }
  if (g[0] === 0x2002) return isCloudMetadataWords(g[1], g[2]);
  if (g[0] === 0x2001 && g[1] === 0) return isCloudMetadataWords(~g[6] & 0xffff, ~g[7] & 0xffff);
  return false;
}

function isBlockedIpInBrowser(rawIp) {
  let ip = String(rawIp ?? '').trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (!ip || ip.includes('%')) return true;
  const v4 = parseIpv4Octets(ip);
  if (v4) return isBlockedIpv4Octets(v4[0], v4[1], v4[2]);
  const g = parseIpv6Groups(ip);
  if (!g) return true;
  const emb = (hi, lo) => isBlockedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff);
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) return emb(g[6], g[7]);
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return emb(g[6], g[7]);
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return emb(g[6], g[7]);
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;
  if (g[0] === 0x2002) return emb(g[1], g[2]);
  if (g[0] === 0x2001 && g[1] === 0) return emb(~g[6] & 0xffff, ~g[7] & 0xffff);
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  return false;
}

async function assertAllowedBrowserUrl(rawUrl, allowPrivateUrls) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? ''));
  } catch {
    throw new Error('Blocked invalid browser URL: ' + String(rawUrl ?? ''));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Blocked disallowed browser URL protocol: ' + parsed.protocol);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Blocked browser URL with embedded credentials');
  }
  const normalized = parsed.hostname.trim().toLowerCase().replace(/\\.+$/, '');
  const bare = normalized.startsWith('[') && normalized.endsWith(']') ? normalized.slice(1, -1) : normalized;
  if (!bare) throw new Error('Blocked browser URL with empty hostname');
  if (isCloudMetadataHost(bare)) {
    throw new Error('Blocked cloud metadata host in browser: ' + parsed.hostname);
  }
  if (!allowPrivateUrls) {
    if (
      BLOCKED_HOSTNAMES.has(bare) ||
      BLOCKED_HOST_SUFFIXES.some((suffix) => bare.endsWith(suffix))
    ) {
      throw new Error('Blocked local/internal host in browser: ' + parsed.hostname);
    }
    if (netIsIP(bare) !== 0 && isBlockedIpInBrowser(bare)) {
      throw new Error('Blocked private, loopback, or reserved IP in browser: ' + parsed.hostname);
    }
  }
  if (netIsIP(bare) === 0) {
    let records;
    try {
      records = await dnsPromises.lookup(bare, {all: true, verbatim: true});
    } catch (err) {
      throw new Error('Browser DNS validation failed for "' + parsed.hostname + '": ' + (err instanceof Error ? err.message : String(err)));
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error('Browser DNS validation returned no addresses for "' + parsed.hostname + '"');
    }
    for (const rec of records) {
      const addr = String(rec?.address ?? '').trim().toLowerCase().replace(/^\\[|\\]$/g, '');
      if (!addr || netIsIP(addr) === 0) {
        throw new Error('Browser DNS validation returned invalid IP for "' + parsed.hostname + '"');
      }
      if (isCloudMetadataHost(addr)) {
        throw new Error('Blocked cloud metadata IP (' + addr + ') resolved in browser for "' + parsed.hostname + '"');
      }
      if (!allowPrivateUrls && isBlockedIpInBrowser(addr)) {
        throw new Error('Blocked private, loopback, or reserved IP (' + addr + ') resolved in browser for "' + parsed.hostname + '"');
      }
    }
  }
}

async function assertAllowedBrowserUrlOrEvacuate(page, rawUrl, allowPrivateUrls) {
  try {
    await assertAllowedBrowserUrl(rawUrl, allowPrivateUrls);
  } catch (err) {
    await page.goto('about:blank', {timeout: 5000}).catch(() => {});
    throw new Error(
      'Blocked browser navigation/redirect to disallowed target (' +
        String(rawUrl ?? '') +
        '): ' +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

async function assertPopupsAllowed(task, receipt, allowPrivateUrls) {
  const popups = Array.isArray(receipt?.popups) ? receipt.popups : [];
  for (const item of popups) {
    if (!item?.label) continue;
    const popupPage = task.page(item.label);
    const popupUrl = await popupPage.url().catch(() => '');
    if (!popupUrl || popupUrl === 'about:blank') continue;
    try {
      await assertAllowedBrowserUrl(popupUrl, allowPrivateUrls);
    } catch (err) {
      await popupPage.close().catch(() => {});
      throw new Error(
        'Blocked popup navigation to disallowed target (' +
          popupUrl +
          '): ' +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }
}

function buildBlockedUrlPatterns(allowPrivateUrls) {
  const patterns = [
    'http://169.254.169.254/*',
    'https://169.254.169.254/*',
    'http://169.254.169.254:*/*',
    'https://169.254.169.254:*/*',
    'http://100.100.100.200/*',
    'https://100.100.100.200/*',
    'http://100.100.100.200:*/*',
    'https://100.100.100.200:*/*',
    'http://[fd00:ec2::254]/*',
    'https://[fd00:ec2::254]/*',
    'file://*',
  ];
  for (const host of CLOUD_METADATA_HOSTNAMES) {
    patterns.push(
      'http://' + host + '/*',
      'https://' + host + '/*',
      'http://' + host + ':*/*',
      'https://' + host + ':*/*',
    );
  }
  if (!allowPrivateUrls) {
    for (const host of BLOCKED_HOSTNAMES) {
      if (CLOUD_METADATA_HOSTNAMES.has(host)) continue;
      patterns.push(
        'http://' + host + '/*',
        'https://' + host + '/*',
        'http://' + host + ':*/*',
        'https://' + host + ':*/*',
      );
    }
    for (const suffix of BLOCKED_HOST_SUFFIXES) {
      patterns.push(
        'http://*' + suffix + '/*',
        'https://*' + suffix + '/*',
        'http://*' + suffix + ':*/*',
        'https://*' + suffix + ':*/*',
      );
    }
    patterns.push(
      'http://127.*',
      'https://127.*',
      'http://10.*',
      'https://10.*',
      'http://192.168.*',
      'https://192.168.*',
      'http://169.254.*',
      'https://169.254.*',
      'http://0.*',
      'https://0.*',
      'http://[::1]*',
      'https://[::1]*',
      'http://[::]*',
      'https://[::]*',
      'http://[fe8*',
      'https://[fe8*',
      'http://[fe9*',
      'https://[fe9*',
      'http://[fea*',
      'https://[fea*',
      'http://[feb*',
      'https://[feb*',
      'http://[fc*',
      'https://[fc*',
      'http://[fd*',
      'https://[fd*',
      'http://[::ffff:*',
      'https://[::ffff:*',
      'http://[64:ff9b:*',
      'https://[64:ff9b:*',
      'http://[2002:*',
      'https://[2002:*',
    );
    for (let second = 16; second <= 31; second++) {
      patterns.push('http://172.' + second + '.*', 'https://172.' + second + '.*');
    }
    for (let second = 64; second <= 127; second++) {
      patterns.push('http://100.' + second + '.*', 'https://100.' + second + '.*');
    }
  }
  return patterns;
}

async function installNetworkGuard(page, allowPrivateUrls) {
  const patterns = buildBlockedUrlPatterns(allowPrivateUrls);
  try {
    await page.cdp('Network.enable');
    await page.cdp('Network.setBlockedURLs', {
      urlPatterns: patterns.map((urlPattern) => ({urlPattern, block: true})),
    });
  } catch {
    try {
      await page.cdp('Network.setBlockedURLs', {urls: patterns});
    } catch {
      // Best-effort subresource block; navigation/redirect boundary guard below still enforces URL+DNS checks.
    }
  }
}

function sliceText(text, offset, maxChars) {
  const cps = Array.from(String(text ?? ''));
  const totalChars = cps.length;
  const start = Math.min(totalChars, Math.max(0, offset));
  const slice = cps.slice(start, start + maxChars).join('');
  return {content: slice, totalChars, offset: start};
}

async function resolveSpace(spaceId, goal) {
  if (spaceId == null) {
    return await taskSpace(goal || 'web fallback');
  }
  const entry = (await listTaskSpaces()).find((s) => s.id === spaceId);
  if (!entry) {
    throw new Error('Task space ' + spaceId + ' not found. Call action "tabs" without spaceId or action "open" to start a new space.');
  }
  if (entry.ownership === 'user') return await claimTaskSpace(spaceId);
  if (entry.ownership === 'agentDelegatedToUser') return await takeOverTaskSpace(spaceId);
  return await taskSpace(spaceId);
}

async function resolvePage(task, pageLabel, createNew) {
  if (createNew) return await task.newPage();
  const managed = await task.pages();
  if (pageLabel) {
    const found = managed.find((p) => p.label === pageLabel);
    if (!found) {
      const available = managed.map((p) => p.label).join(', ') || '(none)';
      throw new Error('Page "' + pageLabel + '" not found in space ' + task.spaceId + '. Available managed pages: ' + available);
    }
    return found;
  }
  if (managed.length > 0) return managed[0];
  const tabs = await task.tabs();
  if (tabs.length > 0) {
    const active = tabs.find((t) => t.active) ?? tabs[0];
    return await task.adopt(active.page);
  }
  return await task.newPage();
}

async function capturePage(page, scope, root, allowPrivateUrls) {
  const url = await page.url();
  await assertAllowedBrowserUrlOrEvacuate(page, url, allowPrivateUrls);
  const title = await page.title();
  let snap;
  if (scope === 'full_page') {
    snap = await page.snapshot({scope: 'full_page'});
  } else if (scope === 'subtree') {
    snap = await page.snapshot({scope: 'subtree', root});
  } else {
    snap = await page.snapshot();
  }
  return {url, title, snapshot: String(snap ?? '')};
}

try {
  switch (INPUT.action) {
    case 'tabs': {
      if (INPUT.spaceId == null) {
        const spaces = await listTaskSpaces();
        emit({ok: true, data: {spaces}});
      } else {
        const task = await resolveSpace(INPUT.spaceId);
        const tabs = await task.tabs();
        const pages = (await task.pages()).map((p) => p.label);
        emit({
          ok: true,
          spaceId: task.spaceId,
          data: {
            spaceId: task.spaceId,
            pages,
            tabs: tabs.map((t) => ({
              label: t.label ?? null,
              title: t.title ?? '',
              url: t.url ?? '',
              active: Boolean(t.active),
              openedBy: t.openedBy ?? 'unknown',
            })),
          },
        });
      }
      break;
    }
    case 'open': {
      await assertAllowedBrowserUrl(INPUT.url, INPUT.allowPrivateUrls);
      const task = await resolveSpace(INPUT.spaceId, INPUT.goal);
      const page = await resolvePage(task, INPUT.page, Boolean(INPUT.newTab));
      await installNetworkGuard(page, INPUT.allowPrivateUrls);
      await page.goto(INPUT.url, {timeout: INPUT.timeoutMs});
      const url = await page.url();
      await assertAllowedBrowserUrlOrEvacuate(page, url, INPUT.allowPrivateUrls);
      const title = await page.title();
      let sliced = {content: '', totalChars: 0, offset: 0};
      if (INPUT.snapshotAfter !== false) {
        const snap = await page.snapshot();
        sliced = sliceText(snap, INPUT.offset, INPUT.maxChars);
      }
      emit({ok: true, spaceId: task.spaceId, page: page.label, url, title, ...sliced});
      break;
    }
    case 'snapshot': {
      const task = await resolveSpace(INPUT.spaceId);
      const page = await resolvePage(task, INPUT.page, false);
      const captured = await capturePage(page, INPUT.scope, INPUT.root, INPUT.allowPrivateUrls);
      const sliced = sliceText(captured.snapshot, INPUT.offset, INPUT.maxChars);
      emit({ok: true, spaceId: task.spaceId, page: page.label, url: captured.url, title: captured.title, ...sliced});
      break;
    }
    case 'read_text': {
      const task = await resolveSpace(INPUT.spaceId);
      const page = await resolvePage(task, INPUT.page, false);
      const url = await page.url();
      await assertAllowedBrowserUrlOrEvacuate(page, url, INPUT.allowPrivateUrls);
      const title = await page.title();
      const extracted = await page.evaluate((sel) => {
        const target = sel ? document.querySelector(sel) : document.body;
        if (!target) return {found: false, text: ''};
        const text = typeof target.innerText === 'string' ? target.innerText : (target.textContent ?? '');
        return {found: true, text};
      }, INPUT.selector ?? null);
      if (!extracted.found) {
        throw new Error('No element matched selector: ' + INPUT.selector);
      }
      const sliced = sliceText(extracted.text, INPUT.offset, INPUT.maxChars);
      emit({ok: true, spaceId: task.spaceId, page: page.label, url, title, ...sliced});
      break;
    }
    case 'click': {
      const task = await resolveSpace(INPUT.spaceId);
      const page = await resolvePage(task, INPUT.page, false);
      const preUrl = await page.url();
      if (preUrl && preUrl !== 'about:blank') {
        await assertAllowedBrowserUrlOrEvacuate(page, preUrl, INPUT.allowPrivateUrls);
      }
      const opts = INPUT.label ? {timeout: INPUT.timeoutMs, label: INPUT.label} : {timeout: INPUT.timeoutMs};
      const receipt = await page.click(INPUT.selector, opts);
      await assertPopupsAllowed(task, receipt, INPUT.allowPrivateUrls);
      const url = await page.url();
      await assertAllowedBrowserUrlOrEvacuate(page, url, INPUT.allowPrivateUrls);
      const title = await page.title();
      let sliced = {content: '', totalChars: 0, offset: 0};
      if (INPUT.snapshotAfter !== false) {
        const snap = await page.snapshot();
        sliced = sliceText(snap, INPUT.offset, INPUT.maxChars);
      }
      emit({
        ok: true,
        spaceId: task.spaceId,
        page: page.label,
        url,
        title,
        data: {
          popups: receipt?.popups ?? [],
          dialog: receipt?.dialog ?? null,
        },
        ...sliced,
      });
      break;
    }
    case 'fill': {
      const task = await resolveSpace(INPUT.spaceId);
      const page = await resolvePage(task, INPUT.page, false);
      const preUrl = await page.url();
      if (preUrl && preUrl !== 'about:blank') {
        await assertAllowedBrowserUrlOrEvacuate(page, preUrl, INPUT.allowPrivateUrls);
      }
      await page.fill(INPUT.selector, INPUT.text, {timeout: INPUT.timeoutMs});
      if (INPUT.submit) {
        await page.press(INPUT.selector, 'Enter', {timeout: INPUT.timeoutMs});
      }
      const url = await page.url();
      await assertAllowedBrowserUrlOrEvacuate(page, url, INPUT.allowPrivateUrls);
      const title = await page.title();
      let sliced = {content: '', totalChars: 0, offset: 0};
      if (INPUT.snapshotAfter !== false) {
        const snap = await page.snapshot();
        sliced = sliceText(snap, INPUT.offset, INPUT.maxChars);
      }
      emit({ok: true, spaceId: task.spaceId, page: page.label, url, title, ...sliced});
      break;
    }
    case 'press': {
      const task = await resolveSpace(INPUT.spaceId);
      const page = await resolvePage(task, INPUT.page, false);
      const preUrl = await page.url();
      if (preUrl && preUrl !== 'about:blank') {
        await assertAllowedBrowserUrlOrEvacuate(page, preUrl, INPUT.allowPrivateUrls);
      }
      if (INPUT.selector) {
        await page.press(INPUT.selector, INPUT.key, {timeout: INPUT.timeoutMs});
      } else {
        await page.keyboard.press(INPUT.key);
      }
      const url = await page.url();
      await assertAllowedBrowserUrlOrEvacuate(page, url, INPUT.allowPrivateUrls);
      const title = await page.title();
      let sliced = {content: '', totalChars: 0, offset: 0};
      if (INPUT.snapshotAfter !== false) {
        const snap = await page.snapshot();
        sliced = sliceText(snap, INPUT.offset, INPUT.maxChars);
      }
      emit({ok: true, spaceId: task.spaceId, page: page.label, url, title, ...sliced});
      break;
    }
    case 'scroll': {
      const task = await resolveSpace(INPUT.spaceId);
      const page = await resolvePage(task, INPUT.page, false);
      const preUrl = await page.url();
      if (preUrl && preUrl !== 'about:blank') {
        await assertAllowedBrowserUrlOrEvacuate(page, preUrl, INPUT.allowPrivateUrls);
      }
      const delta = INPUT.direction === 'up' ? -INPUT.amount : INPUT.amount;
      const scroll = await page.evaluate((dy) => {
        window.scrollBy(0, dy);
        return {
          scrollY: Math.round(window.scrollY),
          scrollHeight: Math.round(document.documentElement?.scrollHeight ?? 0),
          innerHeight: Math.round(window.innerHeight),
        };
      }, delta);
      const url = await page.url();
      await assertAllowedBrowserUrlOrEvacuate(page, url, INPUT.allowPrivateUrls);
      const title = await page.title();
      let sliced = {content: '', totalChars: 0, offset: 0};
      if (INPUT.snapshotAfter !== false) {
        const snap = await page.snapshot();
        sliced = sliceText(snap, INPUT.offset, INPUT.maxChars);
      }
      emit({ok: true, spaceId: task.spaceId, page: page.label, url, title, data: {scroll}, ...sliced});
      break;
    }
    case 'hand_off': {
      const task = await resolveSpace(INPUT.spaceId);
      await task.handOff();
      emit({
        ok: true,
        spaceId: task.spaceId,
        data: {
          handedOff: true,
          message: 'Control handed off to the user in Ego Lite. Ask the user to complete the manual step (login/CAPTCHA/2FA) and confirm before resuming with the same spaceId.',
        },
      });
      break;
    }
    case 'close': {
      const entry = (await listTaskSpaces()).find((s) => s.id === INPUT.spaceId);
      if (!entry) {
        emit({ok: true, spaceId: INPUT.spaceId, data: {closed: true, alreadyClosed: true}});
      } else {
        const task = await resolveSpace(INPUT.spaceId);
        await task.finish({keep: INPUT.keep ?? []});
        emit({ok: true, spaceId: INPUT.spaceId, data: {closed: true, keep: INPUT.keep ?? []}});
      }
      break;
    }
    default:
      throw new Error('Unknown action: ' + String(INPUT.action));
  }
} catch (error) {
  emit({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    code: error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined,
  });
}
`;
}

export function runEgoProcess(request: EgoProcessRequest): Promise<EgoProcessResult> {
  if (request.signal?.aborted) {
    return Promise.resolve({exitCode: null, stdout: '', stderr: '', aborted: true});
  }
  return new Promise(resolve => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(request.executable, [...request.args], {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (killEscalationTimer !== undefined) clearTimeout(killEscalationTimer);
      request.signal?.removeEventListener('abort', onAbort);
    };

    const finish = (result: EgoProcessResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const terminateChild = () => {
      try {
        child.kill();
      } catch {
        // ignore if already exited
      }
      if (killEscalationTimer === undefined) {
        killEscalationTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 2_000);
        killEscalationTimer.unref?.();
      }
    };

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, request.timeoutMs);
    timeoutTimer.unref?.();

    request.signal?.addEventListener('abort', onAbort, {once: true});

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_RAW_STREAM_BYTES) return;
      const remaining = MAX_RAW_STREAM_BYTES - stdoutBytes;
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_RAW_STREAM_BYTES) return;
      const remaining = MAX_RAW_STREAM_BYTES - stderrBytes;
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({
        exitCode: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        aborted,
        spawnErrorCode: error.code,
        spawnErrorMessage: error.message,
      });
    });

    child.on('close', exitCode => {
      finish({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        aborted,
      });
    });

    child.stdin.on('error', () => {
      // Child may exit before consuming stdin; error/close handler reports the outcome.
    });
    child.stdin.end(request.stdin, 'utf8');
  });
}

function parseMarkedPayload(stdout: string, stderr: string, marker: string): ParsedScriptPayload | null {
  // On Windows ego-browser 0.6.x, console.log from `ego-browser nodejs` writes to stderr; check both streams.
  const combined = `${stdout}\n${stderr}`;
  const lines = combined.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const idx = line.indexOf(marker);
    if (idx === -1) continue;
    const rawJson = line.slice(idx + marker.length).trim();
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (parsed && typeof parsed === 'object' && 'ok' in parsed && typeof (parsed as {ok: unknown}).ok === 'boolean') {
        return parsed as ParsedScriptPayload;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function truncateCodePoints(text: string, maxChars: number): {text: string; truncated: boolean; total: number} {
  const codePoints = Array.from(text);
  if (codePoints.length <= maxChars) {
    return {text, truncated: false, total: codePoints.length};
  }
  return {
    text: codePoints.slice(0, maxChars).join(''),
    truncated: true,
    total: codePoints.length,
  };
}

function buildCliArgs(serverName?: string): readonly string[] {
  if (serverName === undefined) return ['nodejs'];
  if (!SERVER_NAME_RE.test(serverName)) {
    throw new Error('Invalid ego-browser serverName: expected 1-64 ASCII letters, digits, ".", "_", or "-"');
  }
  return [`--ego-server-name=${serverName}`, 'nodejs'];
}

function formatSuccessOutput(
  input: ValidatedEgoInput,
  payload: ParsedScriptPayload,
): {text: string; truncated: boolean} {
  const headerLines: string[] = [`action: ${input.action}`];
  if (payload.spaceId !== undefined) headerLines.push(`spaceId: ${payload.spaceId}`);
  if (payload.page !== undefined) headerLines.push(`page: ${payload.page}`);
  if (payload.url !== undefined) headerLines.push(`url: ${payload.url}`);
  if (payload.title !== undefined) headerLines.push(`title: ${payload.title}`);
  if (payload.data !== undefined && Object.keys(payload.data).length > 0) {
    headerLines.push(`data: ${JSON.stringify(payload.data)}`);
  }

  let body = '';
  let truncated = false;
  if (payload.content !== undefined && payload.content.length > 0) {
    const bounded = truncateCodePoints(payload.content, input.maxChars);
    body = bounded.text;
    const reportedTotal = payload.totalChars ?? bounded.total;
    const start = payload.offset ?? input.offset;
    const end = start + Array.from(body).length;
    truncated = bounded.truncated || end < reportedTotal;
    if (truncated || start > 0) {
      const more = end < reportedTotal ? `; pass offset=${end} to read more` : '; end of content';
      body += `\n\n[ego_browser output slice: chars ${start}-${end} of ${reportedTotal}${more}]`;
    }
  } else if (payload.totalChars === 0 && (input.action === 'snapshot' || input.action === 'read_text')) {
    body = '(empty page content)';
  }

  const text = body ? `${headerLines.join('\n')}\n\n${body}` : headerLines.join('\n');
  return {text, truncated};
}

export function egoTools(
  event: (kind: 'tool') => void,
  deps: EgoToolDeps = {},
) {
  const executable = deps.executable ?? 'ego-browser';
  if (!executable.trim() || CONTROL_CHARS_RE.test(executable)) {
    throw new Error('Invalid ego-browser executable path');
  }
  const cliArgs = buildCliArgs(deps.serverName);
  const runner = deps.runner ?? runEgoProcess;

  const egoBrowser = defineTool({
    name: 'ego_browser',
    description:
      'Safe, allowlisted fallback browser tool backed by Ego Lite (ego-browser). ' +
      'Use ONLY when web_fetch fails (401/403/429, bot wall, JS-only SPA), requires logged-in browser context, or needs interactive steps (click/fill/press/scroll). ' +
      'Allowed actions: open, snapshot, read_text, click, fill, press, scroll, tabs, hand_off, close. ' +
      'Never accepts arbitrary shell commands, JavaScript, or file:///javascript: URLs. ' +
      'On login/CAPTCHA/2FA walls, call action="hand_off" and ask the user to complete it in Ego Lite. ' +
      'Call action="close" with the spaceId when done.',
    parameters: egoBrowserParameters,
    // Browser actions mutate tabs/DOM/external web state; never auto-replay an interrupted call on recovery.
    replay: 'unsafe',
    executionMode: 'sequential',
    outputLimits: {
      maxBytes: 32 * 1024,
      maxLines: 500,
      retain: 'head',
    },
    execute: async (rawArgs, _api, context) => {
      event('tool');
      if (deps.offline) {
        throw new Error(
          'Offline mode blocks ego_browser (no external browser or network side effects allowed in offline mode).',
        );
      }

      const input = validateEgoInput(rawArgs, {
        allowPrivateUrls: deps.allowPrivateUrls,
        defaultTimeoutMs: deps.defaultTimeoutMs,
        maxOutputChars: deps.maxOutputChars,
      });

      if (input.action === 'open' && input.url !== undefined) {
        if (context.abortSignal?.aborted) {
          throw new Error('ego_browser execution was aborted.');
        }
        await validateEgoUrlWithDns(input.url, {
          allowPrivateUrls: input.allowPrivateUrls,
          lookup: deps.lookup,
        });
        if (context.abortSignal?.aborted) {
          throw new Error('ego_browser execution was aborted.');
        }
      }

      const marker = `__EGO_TOOL_RESULT_${randomBytes(8).toString('hex')}__:`;
      const script = buildEgoScript(input, marker);

      const proc = await runner({
        executable,
        args: cliArgs,
        stdin: script,
        timeoutMs: input.timeoutMs,
        signal: context.abortSignal,
      });

      if (proc.spawnErrorCode === 'ENOENT') {
        throw new Error(
          `ego-browser CLI ("${executable}") was not found on PATH. Install Ego Lite and ensure ego-browser is on PATH, or use web_search / web_fetch for public pages.`,
        );
      }
      if (proc.spawnErrorCode || proc.spawnErrorMessage) {
        throw new Error(
          `Failed to start ego-browser (${proc.spawnErrorCode ?? 'spawn_error'}): ${proc.spawnErrorMessage ?? 'unknown error'}`,
        );
      }
      if (proc.aborted) {
        throw new Error('ego_browser execution was aborted.');
      }
      if (proc.timedOut) {
        throw new Error(
          `ego_browser action "${input.action}" timed out after ${input.timeoutMs}ms. Inspect the page or retry with a bounded timeoutMs.`,
        );
      }

      const payload = parseMarkedPayload(proc.stdout, proc.stderr, marker);
      if (!payload) {
        const rawDiag = `${proc.stderr}\n${proc.stdout}`.trim();
        const diagSnippet = truncateCodePoints(rawDiag || '(no output)', 800).text;
        throw new Error(
          `ego-browser exited with code ${proc.exitCode ?? 'null'} without a valid tool result: ${diagSnippet}`,
        );
      }
      if (!payload.ok) {
        const codePrefix = payload.code ? `[${payload.code}] ` : '';
        throw new Error(`ego_browser ${input.action} failed: ${codePrefix}${payload.error ?? 'unknown error'}`);
      }

      const formatted = formatSuccessOutput(input, payload);
      return {
        output: [{type: 'text', text: formatted.text}],
        details: {
          action: input.action,
          ...(payload.spaceId !== undefined ? {spaceId: payload.spaceId} : {}),
          ...(payload.page !== undefined ? {page: payload.page} : {}),
          ...(payload.url !== undefined ? {url: payload.url} : {}),
          ...(payload.title !== undefined ? {title: payload.title} : {}),
          truncated: formatted.truncated,
        },
      };
    },
  });

  return [egoBrowser];
}
