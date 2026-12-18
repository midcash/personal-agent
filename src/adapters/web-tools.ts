import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {Readable} from 'node:stream';
import zlib from 'node:zlib';
import {Type} from '@earendil-works/pi-ai';
import {defineTool} from '@earendil-works/pi-durable';
import {Defuddle} from 'defuddle/node';
import {parseHTML} from 'linkedom';

export const ALLOWED_SEARCH_ENGINES = ['auto', 'bing', 'duckduckgo', 'baidu', 'hackernews'] as const;
export type SearchEngineOption = (typeof ALLOWED_SEARCH_ENGINES)[number];
export type ConcreteSearchEngine = Exclude<SearchEngineOption, 'auto'>;

export const MAX_SEARCH_QUERY_LENGTH = 300;
export const DEFAULT_SEARCH_LIMIT = 5;
export const MIN_SEARCH_LIMIT = 1;
export const MAX_SEARCH_LIMIT = 10;
export const DEFAULT_SEARCH_TIMEOUT_MS = 10_000;

export const MAX_FETCH_URL_LENGTH = 2048;
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_FETCH_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_FETCH_MAX_REDIRECTS = 5;
export const DEFAULT_FETCH_MAX_CHARS = 8000;
export const MIN_FETCH_MAX_CHARS = 200;
export const MAX_FETCH_MAX_CHARS = 20_000;

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
  engine: ConcreteSearchEngine;
}

export interface LookupAddress {
  address: string;
  family: number;
}

export type LookupFn = (
  hostname: string,
  options: {all: true; verbatim: true},
) => Promise<readonly LookupAddress[]>;

export interface WebToolsDeps {
  fetch?: typeof globalThis.fetch;
  lookup?: LookupFn;
  offline?: boolean;
  searchTimeoutMs?: number;
  fetchTimeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
}

export interface FetchFallbackHint {
  status: 'fallback_suggested';
  reason: 'http_unauthorized' | 'http_forbidden' | 'http_rate_limited' | 'bot_challenge' | 'empty_body' | 'js_required_spa';
  httpStatus: number;
  url: string;
  suggestedAction: 'try_alternate_source';
  hint: string;
}

const defaultLookup: LookupFn = async (hostname, options) => {
  const results = await dns.promises.lookup(hostname, options);
  return results;
};

function getFetch(deps?: WebToolsDeps): typeof globalThis.fetch {
  return deps?.fetch ?? globalThis.fetch;
}

function getLookup(deps?: WebToolsDeps): LookupFn {
  return deps?.lookup ?? defaultLookup;
}

function cleanInlineText(text: string | null | undefined, maxLength: number): string {
  const collapsed = (text ?? '').replace(/\s+/g, ' ').trim();
  const codePoints = Array.from(collapsed);
  if (codePoints.length <= maxLength) return collapsed;
  return codePoints.slice(0, maxLength - 1).join('') + '…';
}

function containsCjk(text: string): boolean {
  return /[\u3400-\u9FFF\uF900-\uFAFF]/.test(text);
}

function isOfflineNetworkError(error: unknown): boolean {
  return error instanceof Error && /Offline mode blocks outbound network/i.test(error.message);
}

async function withTimeoutSignal<T>(
  timeoutMs: number,
  parentSignal: AbortSignal | undefined,
  label: string,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parentSignal?.aborted) {
    throw new Error(`${label}已取消`);
  }
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort(parentSignal?.reason ?? new Error(`${label}已取消`));
  parentSignal?.addEventListener('abort', onParentAbort, {once: true});
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`${label}超时（超过 ${timeoutMs}ms）`));
  }, timeoutMs);

  try {
    return await fn(controller.signal);
  } catch (error) {
    if (timedOut) {
      throw new Error(`${label}超时（超过 ${timeoutMs}ms）`, {cause: error});
    }
    if (parentSignal?.aborted) {
      throw new Error(`${label}已取消`, {cause: error});
    }
    throw error;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, label: string): Promise<T> {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error(`${label}已中止`);
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error(`${label}已中止`));
    };
    signal.addEventListener('abort', onAbort, {once: true});
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// SSRF & URL validation
// ---------------------------------------------------------------------------

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

export function isBlockedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 unspecified / current network
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT + Alibaba Cloud metadata 100.100.100.200
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local + cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Groups(rawIp: string): number[] | null {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  if (!ip || ip.includes('%')) return null;

  // Handle dotted IPv4 tail (e.g. ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parseHalf = (segment: string): number[] | null => {
    if (!segment) return [];
    const parts = segment.split(':');
    const values: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      values.push(parseInt(part, 16));
    }
    return values;
  };

  const left = parseHalf(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseHalf(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function embeddedIpv4Blocked(hi: number, lo: number): boolean {
  return isBlockedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
}

export function isBlockedIp(rawIp: string): boolean {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  if (!ip) return true;
  if (ip.includes('%')) return true; // Scoped IPv6 link-local zone identifier

  const v4 = parseIpv4Octets(ip);
  if (v4) {
    return isBlockedIpv4Octets(v4[0], v4[1], v4[2], v4[3]);
  }

  const g = parseIpv6Groups(ip);
  if (!g) return true; // Fail closed on unparseable IP

  // ::/96 (unspecified ::, loopback ::1, deprecated IPv4-compatible ::w.x.y.z)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return embeddedIpv4Blocked(g[6], g[7]);
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return embeddedIpv4Blocked(g[6], g[7]);
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return embeddedIpv4Blocked(g[6], g[7]);
  }
  // 64:ff9b:1::/48 (NAT64 local-use)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) {
    return true;
  }
  // 100::/64 (discard-only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
    return true;
  }
  // 2001::/32 (Teredo tunneling)
  if (g[0] === 0x2001 && g[1] === 0x0000) {
    return true;
  }
  // 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) {
    return true;
  }
  // 2002::/16 (6to4 — inspect embedded IPv4)
  if (g[0] === 0x2002) {
    return embeddedIpv4Blocked(g[1], g[2]);
  }
  // fc00::/7 (Unique Local Addresses, includes fd00:ec2::254 AWS IPv6 metadata)
  if ((g[0] & 0xfe00) === 0xfc00) {
    return true;
  }
  // fe80::/10 (Link-local)
  if ((g[0] & 0xffc0) === 0xfe80) {
    return true;
  }
  // fec0::/10 (Site-local, deprecated)
  if ((g[0] & 0xffc0) === 0xfec0) {
    return true;
  }
  // ff00::/8 (Multicast)
  if ((g[0] & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

export const CLOUD_METADATA_HOSTNAMES: ReadonlySet<string> = new Set([
  'metadata',
  'metadata.goog',
  'metadata.google.internal',
  'instance-data',
]);

export const BLOCKED_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  ...CLOUD_METADATA_HOSTNAMES,
]);

export const BLOCKED_HOST_SUFFIXES: readonly string[] = [
  '.localhost',
  '.localhost.localdomain',
  '.local',
  '.internal',
  '.home.arpa',
];

export function validateFetchUrlSyntax(rawUrl: string): {url: URL; normalizedHost: string} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('URL 不能为空');
  }
  if (trimmed.length > MAX_FETCH_URL_LENGTH) {
    throw new Error(`URL 长度超过上限（${MAX_FETCH_URL_LENGTH} 字符）`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效 URL：${trimmed}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅允许 http/https 协议，已拒绝协议：${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('出于安全限制，不允许在 URL 中携带认证凭据');
  }

  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const normalizedHost = host.replace(/\.+$/, '');
  if (!normalizedHost) {
    throw new Error('URL 缺少有效主机名');
  }

  if (
    BLOCKED_HOSTNAMES.has(normalizedHost) ||
    BLOCKED_HOST_SUFFIXES.some(suffix => normalizedHost.endsWith(suffix))
  ) {
    throw new Error(`出于 SSRF 安全防护，禁止访问本机或内网域名：${normalizedHost}`);
  }

  if (net.isIP(normalizedHost) !== 0) {
    if (isBlockedIp(normalizedHost)) {
      throw new Error(`出于 SSRF 安全防护，禁止访问私网、环回、链路本地或元数据 IP：${normalizedHost}`);
    }
  }

  return {url: parsed, normalizedHost};
}

export interface ResolvedFetchTarget {
  url: URL;
  pinnedAddress: LookupAddress;
}

export async function validateAndResolveFetchUrl(
  rawUrl: string,
  lookup: LookupFn,
  signal: AbortSignal,
): Promise<ResolvedFetchTarget> {
  const {url, normalizedHost} = validateFetchUrlSyntax(rawUrl);

  const literalFamily = net.isIP(normalizedHost);
  if (literalFamily !== 0) {
    return {
      url,
      pinnedAddress: {address: normalizedHost, family: literalFamily},
    };
  }

  let addresses: readonly LookupAddress[];
  try {
    addresses = await raceAbort(
      lookup(normalizedHost, {all: true, verbatim: true}),
      signal,
      'DNS 解析',
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`DNS 解析失败（${normalizedHost}）：${message}`, {cause: error});
  }

  if (!addresses || addresses.length === 0) {
    throw new Error(`DNS 解析未返回任何地址：${normalizedHost}`);
  }

  for (const entry of addresses) {
    if (isBlockedIp(entry.address)) {
      throw new Error(
        `出于 SSRF 安全防护，域名 ${normalizedHost} 解析到受限地址 ${entry.address}，已拦截请求`,
      );
    }
  }

  const chosen = addresses[0];
  const family = chosen.family === 6 || net.isIP(chosen.address) === 6 ? 6 : 4;
  return {
    url,
    pinnedAddress: {address: chosen.address, family},
  };
}

function toWebHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

export async function fetchPinnedHttpResponse(
  url: URL,
  pinnedAddress: LookupAddress,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('请求已中止');
  }

  const isHttps = url.protocol === 'https:';
  const cleanHost =
    url.hostname.startsWith('[') && url.hostname.endsWith(']')
      ? url.hostname.slice(1, -1)
      : url.hostname;
  const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
  const family = pinnedAddress.family === 6 || net.isIP(pinnedAddress.address) === 6 ? 6 : 4;

  const pinnedLookup: http.RequestOptions['lookup'] = (_hostname, options, callback) => {
    if (options && typeof options === 'object' && options.all) {
      callback(null, [{address: pinnedAddress.address, family}]);
      return;
    }
    callback(null, pinnedAddress.address, family);
  };

  const requestHeaders: http.OutgoingHttpHeaders = {
    ...headers,
    host: url.host,
    'accept-encoding': 'gzip, deflate, br',
  };

  const baseOptions: http.RequestOptions = {
    hostname: cleanHost,
    port,
    path: `${url.pathname}${url.search}`,
    method: 'GET',
    headers: requestHeaders,
    lookup: pinnedLookup,
    agent: false,
    signal,
  };

  const requestOptions: https.RequestOptions = isHttps
    ? {
        ...baseOptions,
        servername: net.isIP(cleanHost) === 0 ? cleanHost : undefined,
      }
    : baseOptions;

  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    let req: http.ClientRequest;
    try {
      req = isHttps ? https.request(requestOptions) : http.request(baseOptions);
    } catch (error) {
      fail(error);
      return;
    }

    req.once('error', fail);
    req.once('response', res => {
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;

      const status = res.statusCode ?? 500;
      const responseHeaders = toWebHeaders(res.headers);
      const isNullBodyStatus =
        status === 204 ||
        status === 205 ||
        status === 304 ||
        status === 301 ||
        status === 302 ||
        status === 303 ||
        status === 307 ||
        status === 308;

      if (isNullBodyStatus) {
        res.resume();
        res.destroy();
        resolve(new Response(null, {status, headers: responseHeaders}));
        return;
      }

      const rawEncoding = res.headers['content-encoding'];
      const encodings = (Array.isArray(rawEncoding) ? rawEncoding.join(',') : (rawEncoding ?? ''))
        .split(',')
        .map(part => part.trim().toLowerCase())
        .filter(part => part && part !== 'identity');

      let bodyStream: Readable = res;
      const cleanupStreams: Readable[] = [res];

      for (let i = encodings.length - 1; i >= 0; i--) {
        const encoding = encodings[i];
        let decoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;
        if (encoding === 'gzip' || encoding === 'x-gzip') {
          decoder = zlib.createGunzip();
        } else if (encoding === 'deflate') {
          decoder = zlib.createInflate();
        } else if (encoding === 'br') {
          decoder = zlib.createBrotliDecompress();
        }
        if (decoder) {
          const prev = bodyStream;
          const next = decoder;
          prev.on('error', err => next.destroy(err));
          next.on('close', () => {
            if (!prev.destroyed) prev.destroy();
          });
          bodyStream = prev.pipe(next);
          cleanupStreams.push(next);
        }
      }

      const onAbort = () => {
        const err = signal.reason instanceof Error ? signal.reason : new Error('请求已中止');
        for (const stream of cleanupStreams) {
          if (!stream.destroyed) stream.destroy(err);
        }
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, {once: true});
        bodyStream.once('close', () => signal.removeEventListener('abort', onAbort));
      }

      const webStream = Readable.toWeb(bodyStream) as ReadableStream<Uint8Array>;
      resolve(new Response(webStream, {status, headers: responseHeaders}));
    });

    req.end();
  });
}

// ---------------------------------------------------------------------------
// Bounded HTTP response reading
// ---------------------------------------------------------------------------

function extractCharset(contentType: string): string {
  const match = /charset\s*=\s*"?([a-zA-Z0-9._-]+)"?/i.exec(contentType);
  return match?.[1] ?? 'utf-8';
}

function decodeTextBytes(bytes: Uint8Array, contentType: string): string {
  const charset = extractCharset(contentType);
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

async function readResponseTextBounded(
  response: Response,
  maxBytes: number,
  contentType: string,
  signal?: AbortSignal,
): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`响应体过大（Content-Length ${declared} 字节，超过上限 ${maxBytes} 字节）`);
    }
  }

  if (!response.body) {
    const rawBuffer = signal
      ? await raceAbort(response.arrayBuffer(), signal, '读取响应体')
      : await response.arrayBuffer();
    const buffer = new Uint8Array(rawBuffer);
    if (buffer.byteLength > maxBytes) {
      throw new Error(`响应体过大（${buffer.byteLength} 字节，超过上限 ${maxBytes} 字节）`);
    }
    return decodeTextBytes(buffer, contentType);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const {done, value} = signal
        ? await raceAbort(reader.read(), signal, '读取响应体')
        : await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`响应体过大（超过上限 ${maxBytes} 字节）`);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decodeTextBytes(combined, contentType);
}

// ---------------------------------------------------------------------------
// Multi-engine web_search adapter (pure Node 22/TS, open-webSearch design)
// ---------------------------------------------------------------------------

function normalizeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function decodeBingUrl(rawHref: string | null | undefined): string | null {
  const normalized = normalizeHttpUrl(rawHref);
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    if (parsed.hostname.endsWith('bing.com') && parsed.pathname.startsWith('/ck/a')) {
      const encoded = parsed.searchParams.get('u');
      if (encoded && encoded.startsWith('a1')) {
        const decoded = Buffer.from(encoded.slice(2), 'base64url').toString('utf8');
        const target = normalizeHttpUrl(decoded);
        if (target) return target;
      }
    }
  } catch {
    // Fall back to original URL.
  }
  return normalized;
}

export function decodeDuckDuckGoUrl(rawHref: string | null | undefined): string | null {
  const normalized = normalizeHttpUrl(rawHref);
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    if (parsed.hostname.endsWith('duckduckgo.com') && parsed.pathname.startsWith('/l/')) {
      const target = parsed.searchParams.get('uddg');
      if (target) {
        const valid = normalizeHttpUrl(target);
        if (valid) return valid;
      }
    }
  } catch {
    // Fall back to original URL.
  }
  return normalized;
}

export function parseBingResults(html: string, limit: number): SearchResultItem[] {
  const {document} = parseHTML(html);
  const items: SearchResultItem[] = [];
  const seen = new Set<string>();

  for (const el of document.querySelectorAll('li.b_algo')) {
    const link = el.querySelector('h2 a');
    const title = cleanInlineText(link?.textContent, 200);
    const url = decodeBingUrl(link?.getAttribute('href'));
    if (!title || !url || seen.has(url)) continue;

    const snippetEl =
      el.querySelector('.b_caption p') ??
      el.querySelector('.b_algoSlug') ??
      el.querySelector('p');
    const snippet = cleanInlineText(snippetEl?.textContent, 400);
    seen.add(url);
    items.push({title, url, snippet, engine: 'bing'});
    if (items.length >= limit) break;
  }
  return items;
}

export function parseDuckDuckGoResults(html: string, limit: number): SearchResultItem[] {
  const {document} = parseHTML(html);
  const items: SearchResultItem[] = [];
  const seen = new Set<string>();

  for (const el of document.querySelectorAll('.result, .results_links')) {
    const link = el.querySelector('a.result__a');
    const title = cleanInlineText(link?.textContent, 200);
    const url = decodeDuckDuckGoUrl(link?.getAttribute('href'));
    if (!title || !url || seen.has(url)) continue;

    const snippetEl = el.querySelector('.result__snippet');
    const snippet = cleanInlineText(snippetEl?.textContent, 400);
    seen.add(url);
    items.push({title, url, snippet, engine: 'duckduckgo'});
    if (items.length >= limit) break;
  }
  return items;
}

export function parseBaiduResults(html: string, limit: number): SearchResultItem[] {
  const {document} = parseHTML(html);
  const items: SearchResultItem[] = [];
  const seen = new Set<string>();

  for (const el of document.querySelectorAll('#content_left .result, #content_left .c-container')) {
    const link = el.querySelector('h3 a');
    const title = cleanInlineText(link?.textContent, 200);
    const muUrl = normalizeHttpUrl(el.getAttribute('mu'));
    const hrefUrl = normalizeHttpUrl(link?.getAttribute('href'));
    const url = muUrl ?? hrefUrl;
    if (!title || !url || seen.has(url)) continue;

    const snippetEl =
      el.querySelector('.c-abstract') ??
      el.querySelector('[class*="content-right"]') ??
      el.querySelector('.c-span-last p') ??
      el.querySelector('p');
    const snippet = cleanInlineText(snippetEl?.textContent, 400);
    seen.add(url);
    items.push({title, url, snippet, engine: 'baidu'});
    if (items.length >= limit) break;
  }
  return items;
}

export function parseHackerNewsResults(jsonText: string, limit: number): SearchResultItem[] {
  const parsed = JSON.parse(jsonText) as {
    hits?: Array<{
      objectID?: string;
      title?: string | null;
      story_title?: string | null;
      url?: string | null;
      story_url?: string | null;
      author?: string | null;
      points?: number | null;
      num_comments?: number | null;
      created_at?: string | null;
    }>;
  };
  const hits = Array.isArray(parsed.hits) ? parsed.hits : [];
  const items: SearchResultItem[] = [];
  const seen = new Set<string>();

  for (const hit of hits) {
    const title = cleanInlineText(hit.title ?? hit.story_title, 200);
    const fallbackItemUrl = hit.objectID
      ? `https://news.ycombinator.com/item?id=${encodeURIComponent(hit.objectID)}`
      : null;
    const url = normalizeHttpUrl(hit.url ?? hit.story_url) ?? fallbackItemUrl;
    if (!title || !url || seen.has(url)) continue;

    const metaParts: string[] = [];
    if (typeof hit.points === 'number') metaParts.push(`${hit.points} points`);
    if (typeof hit.num_comments === 'number') metaParts.push(`${hit.num_comments} comments`);
    if (hit.author) metaParts.push(`by ${hit.author}`);
    if (hit.created_at) metaParts.push(hit.created_at.slice(0, 10));
    const snippet = cleanInlineText(metaParts.join(' · '), 400);

    seen.add(url);
    items.push({title, url, snippet, engine: 'hackernews'});
    if (items.length >= limit) break;
  }
  return items;
}

async function runSingleSearchEngine(
  engine: ConcreteSearchEngine,
  query: string,
  limit: number,
  fetchFn: typeof globalThis.fetch,
  timeoutMs: number,
  maxBytes: number,
  parentSignal: AbortSignal | undefined,
): Promise<SearchResultItem[]> {
  const encoded = encodeURIComponent(query);
  let targetUrl: string;
  let acceptHeader = 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8';

  switch (engine) {
    case 'bing':
      targetUrl = `https://www.bing.com/search?q=${encoded}&count=${Math.min(limit + 4, 15)}`;
      break;
    case 'duckduckgo':
      targetUrl = `https://html.duckduckgo.com/html/?q=${encoded}`;
      break;
    case 'baidu':
      targetUrl = `https://www.baidu.com/s?wd=${encoded}&rn=${Math.min(limit + 4, 15)}`;
      break;
    case 'hackernews':
      targetUrl = `https://hn.algolia.com/api/v1/search?query=${encoded}&hitsPerPage=${limit}`;
      acceptHeader = 'application/json';
      break;
  }

  return await withTimeoutSignal(timeoutMs, parentSignal, `搜索(${engine})`, async signal => {
    const response = await fetchFn(targetUrl, {
      method: 'GET',
      redirect: 'follow',
      signal,
      headers: {
        'user-agent': BROWSER_USER_AGENT,
        accept: acceptHeader,
        'accept-language': containsCjk(query) ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'en-US,en;q=0.9,zh-CN;q=0.7',
      },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    const contentType = response.headers.get('content-type') ?? (engine === 'hackernews' ? 'application/json' : 'text/html');
    const body = await readResponseTextBounded(response, maxBytes, contentType, signal);

    switch (engine) {
      case 'bing':
        return parseBingResults(body, limit);
      case 'duckduckgo':
        return parseDuckDuckGoResults(body, limit);
      case 'baidu':
        return parseBaiduResults(body, limit);
      case 'hackernews':
        return parseHackerNewsResults(body, limit);
    }
  });
}

function formatSearchResults(
  query: string,
  usedEngine: ConcreteSearchEngine,
  results: readonly SearchResultItem[],
): string {
  const lines: string[] = [
    `搜索结果 "${query}"（引擎：${usedEngine}，共 ${results.length} 条）：`,
  ];
  results.forEach((item, idx) => {
    lines.push('');
    lines.push(`${idx + 1}. ${item.title}`);
    lines.push(`   URL: ${item.url}`);
    if (item.snippet) {
      lines.push(`   摘要: ${item.snippet}`);
    }
  });
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// web_fetch fallback detection & HTML -> Markdown extraction
// ---------------------------------------------------------------------------

const STRONG_BOT_CHALLENGE_PATTERNS: readonly RegExp[] = [
  /\/cdn-cgi\/challenge-platform\//i,
  /cf-browser-verification/i,
  /cf_chl_opt/i,
  /<title>\s*Just a moment\.{0,3}\s*<\/title>/i,
  /<title>\s*Attention Required!\s*\|\s*Cloudflare\s*<\/title>/i,
  /Checking your browser before accessing/i,
  /px-captcha/i,
  /datadome\.co\/captcha/i,
];

const WEAK_BOT_CHALLENGE_PATTERNS: readonly RegExp[] = [
  /enable javascript and cookies to continue/i,
  /verify you are human/i,
  /please complete the security check/i,
  /are you a robot/i,
  /access denied/i,
  /人机验证/,
  /安全验证/,
];

const JS_SPA_PATTERNS: readonly RegExp[] = [
  /you need to enable javascript/i,
  /please enable javascript/i,
  /javascript is (?:required|disabled)/i,
  /requires? javascript to/i,
  /id=["'](?:root|app|__next|__nuxt)["'][^>]*>\s*<\/div>/i,
  /data-reactroot/i,
  /请启用\s*JavaScript/i,
  /需要\s*JavaScript/i,
];

export function detectHttpStatusFallback(
  status: number,
  headers: Headers,
  url: string,
  bodySample = '',
): FetchFallbackHint | null {
  if (status === 401) {
    return {
      status: 'fallback_suggested',
      reason: 'http_unauthorized',
      httpStatus: 401,
      url,
      suggestedAction: 'try_alternate_source',
      hint: '目标页面返回 HTTP 401（需要登录认证），无法公开抓取。请改用其他公开来源或搜索摘要。',
    };
  }
  if (status === 403) {
    return {
      status: 'fallback_suggested',
      reason: 'http_forbidden',
      httpStatus: 403,
      url,
      suggestedAction: 'try_alternate_source',
      hint: '目标页面返回 HTTP 403（访问受限或反爬拦截），请改用其他公开来源。',
    };
  }
  if (status === 429) {
    return {
      status: 'fallback_suggested',
      reason: 'http_rate_limited',
      httpStatus: 429,
      url,
      suggestedAction: 'try_alternate_source',
      hint: '目标页面返回 HTTP 429（请求限流），请稍后重试或改用其他公开来源。',
    };
  }
  const cfMitigated = (headers.get('cf-mitigated') ?? '').toLowerCase();
  const serverHeader = (headers.get('server') ?? '').toLowerCase();
  if (
    cfMitigated.includes('challenge') ||
    (status === 503 && (serverHeader.includes('cloudflare') || STRONG_BOT_CHALLENGE_PATTERNS.some(re => re.test(bodySample))))
  ) {
    return {
      status: 'fallback_suggested',
      reason: 'bot_challenge',
      httpStatus: status,
      url,
      suggestedAction: 'try_alternate_source',
      hint: '目标页面触发 Cloudflare/反爬质询。不要绕过验证码或人机验证，请改用其他公开来源。',
    };
  }
  return null;
}

export function detectHtmlFallback(
  rawHtml: string,
  extractedContent: string,
  headers: Headers,
  httpStatus: number,
  url: string,
): FetchFallbackHint | null {
  const cfMitigated = (headers.get('cf-mitigated') ?? '').toLowerCase();
  const nonWsLength = extractedContent.replace(/\s+/g, '').length;

  if (
    cfMitigated.includes('challenge') ||
    (nonWsLength < 400 &&
      (STRONG_BOT_CHALLENGE_PATTERNS.some(re => re.test(rawHtml)) ||
        WEAK_BOT_CHALLENGE_PATTERNS.some(re => re.test(rawHtml))))
  ) {
    return {
      status: 'fallback_suggested',
      reason: 'bot_challenge',
      httpStatus,
      url,
      suggestedAction: 'try_alternate_source',
      hint: '目标页面包含 Cloudflare 或反爬验证页。不要绕过验证码或人机验证，请改用其他公开来源。',
    };
  }

  if (nonWsLength === 0) {
    const looksJsSpa = JS_SPA_PATTERNS.some(re => re.test(rawHtml)) || /<script\b/i.test(rawHtml);
    return {
      status: 'fallback_suggested',
      reason: looksJsSpa ? 'js_required_spa' : 'empty_body',
      httpStatus,
      url,
      suggestedAction: 'try_alternate_source',
      hint: looksJsSpa
        ? '静态抓取未提取到正文，页面可能是依赖 JavaScript 渲染的单页应用（SPA），请改用其他公开来源。'
        : '静态抓取未提取到任何正文内容，请改用其他公开来源。',
    };
  }

  const hasSpaShell = JS_SPA_PATTERNS.some(re => re.test(rawHtml));
  const scriptCount = (rawHtml.match(/<script\b/gi) ?? []).length;
  if (
    (nonWsLength < 120 && hasSpaShell) ||
    (nonWsLength < 40 && scriptCount >= 2 && /<noscript\b/i.test(rawHtml))
  ) {
    return {
      status: 'fallback_suggested',
      reason: 'js_required_spa',
      httpStatus,
      url,
      suggestedAction: 'try_alternate_source',
      hint: '静态抓取仅得到极少内容，页面疑似依赖 JavaScript 动态渲染（SPA），请改用其他公开来源。',
    };
  }

  return null;
}

function isSupportedTextContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0].trim().toLowerCase();
  if (!mime) return true;
  if (mime.startsWith('text/')) return true;
  return (
    mime === 'application/xhtml+xml' ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/ld+json' ||
    mime.endsWith('+json') ||
    mime.endsWith('+xml')
  );
}

function isHtmlContent(contentType: string, body: string): boolean {
  const mime = contentType.split(';', 1)[0].trim().toLowerCase();
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return true;
  if (!mime) {
    const head = body.trimStart().slice(0, 200).toLowerCase();
    return head.startsWith('<!doctype html') || head.startsWith('<html') || head.includes('<body');
  }
  return false;
}

function normalizeMarkdown(markdown: string): string {
  return markdown
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function extractReadableMarkdown(
  html: string,
  url: string,
): Promise<{title: string; author: string; published: string; content: string}> {
  const {document} = parseHTML(html);
  const result = await Defuddle(document as unknown as Document, url, {markdown: true});
  const title = cleanInlineText(result.title || document.title || '', 240);
  const author = cleanInlineText(result.author || '', 120);
  const published = cleanInlineText(result.published || '', 80);
  const content = normalizeMarkdown(result.content || '');
  return {title, author, published, content};
}

function paginateText(text: string, offset: number, maxChars: number): {
  chunk: string;
  start: number;
  end: number;
  total: number;
  hasMore: boolean;
} {
  const codePoints = Array.from(text);
  const total = codePoints.length;
  const start = Math.max(0, Math.floor(offset));
  const size = Math.min(MAX_FETCH_MAX_CHARS, Math.max(MIN_FETCH_MAX_CHARS, Math.floor(maxChars)));
  if (start >= total) {
    return {chunk: '', start, end: total, total, hasMore: false};
  }
  const slice = codePoints.slice(start, start + size);
  const end = start + slice.length;
  return {
    chunk: slice.join(''),
    start,
    end,
    total,
    hasMore: end < total,
  };
}

// ---------------------------------------------------------------------------
// Public Pi Durable tool factory
// ---------------------------------------------------------------------------

export interface WebSearchRunResult {
  readonly usedEngine: ConcreteSearchEngine | null;
  readonly attemptedEngines: readonly ConcreteSearchEngine[];
  readonly results: SearchResultItem[];
}

export function normalizeSearchInput(params: {query: string; limit?: number}) {
  const limit = params.limit ?? DEFAULT_SEARCH_LIMIT;
  const trimmedQuery = typeof params.query === 'string' ? params.query.trim() : '';
  const queryLength = Array.from(trimmedQuery).length;
  if (!trimmedQuery) {
    throw new Error('搜索关键词不能为空');
  }
  if (queryLength > MAX_SEARCH_QUERY_LENGTH) {
    throw new Error(`搜索关键词过长（${queryLength} 字符，上限 ${MAX_SEARCH_QUERY_LENGTH} 字符）`);
  }
  if (!Number.isInteger(limit) || limit < MIN_SEARCH_LIMIT || limit > MAX_SEARCH_LIMIT) {
    throw new Error(`limit 必须为 ${MIN_SEARCH_LIMIT}–${MAX_SEARCH_LIMIT} 的整数`);
  }

  return {query: trimmedQuery, limit};
}

export async function executeWebSearch(
  params: {query: string; limit?: number; engine?: SearchEngineOption; abortSignal?: AbortSignal},
  deps?: WebToolsDeps,
): Promise<WebSearchRunResult> {
  const searchTimeoutMs = deps?.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
  const maxResponseBytes = deps?.maxResponseBytes ?? DEFAULT_FETCH_MAX_BYTES;
  const {query: trimmedQuery, limit} = normalizeSearchInput(params);
  const engine = params.engine ?? 'auto';
  const normalizedEngine = String(engine).trim().toLowerCase();
  if (!(ALLOWED_SEARCH_ENGINES as readonly string[]).includes(normalizedEngine)) {
    throw new Error(
      `不支持的搜索引擎 "${engine}"；允许值：${ALLOWED_SEARCH_ENGINES.join(', ')}`,
    );
  }

  const selected = normalizedEngine as SearchEngineOption;
  if (deps?.offline) {
    throw new Error('Offline mode blocks outbound network');
  }

  const enginePlan: ConcreteSearchEngine[] =
    selected === 'auto'
      ? containsCjk(trimmedQuery)
        ? ['bing', 'baidu', 'duckduckgo']
        : ['bing', 'duckduckgo', 'baidu']
      : [selected];

  const fetchFn = getFetch(deps);
  const errors: string[] = [];
  let succeededEmpty = false;

  for (const currentEngine of enginePlan) {
    if (params.abortSignal?.aborted) {
      throw new Error('搜索已取消');
    }
    try {
      const results = await runSingleSearchEngine(
        currentEngine,
        trimmedQuery,
        limit,
        fetchFn,
        searchTimeoutMs,
        maxResponseBytes,
        params.abortSignal,
      );
      if (results.length > 0) {
        return {usedEngine: currentEngine, attemptedEngines: enginePlan, results};
      }
      succeededEmpty = true;
    } catch (error) {
      if (isOfflineNetworkError(error)) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${currentEngine}: ${message}`);
      if (params.abortSignal?.aborted) {
        throw new Error('搜索已取消', {cause: error});
      }
    }
  }

  if (errors.length === 0 && succeededEmpty) {
    return {usedEngine: null, attemptedEngines: enginePlan, results: []};
  }

  throw new Error(`网页搜索失败（${errors.join('；')}）`);
}

export function webTools(event: (kind: 'tool') => void, deps?: WebToolsDeps) {
  const fetchTimeoutMs = deps?.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxResponseBytes = deps?.maxResponseBytes ?? DEFAULT_FETCH_MAX_BYTES;
  const maxRedirects = deps?.maxRedirects ?? DEFAULT_FETCH_MAX_REDIRECTS;

  const webSearch = defineTool({
    name: 'web_search',
    description:
      'Search the public web across free engines (open-webSearch style multi-engine adapter: auto/bing/duckduckgo/baidu/hackernews) and return concise titles, URLs, and snippets. Prefer web_search first to discover URLs, then use web_fetch to read a specific page.',
    parameters: Type.Object({
      query: Type.String({
        minLength: 1,
        maxLength: MAX_SEARCH_QUERY_LENGTH,
        description: `Search query (1–${MAX_SEARCH_QUERY_LENGTH} characters).`,
      }),
      limit: Type.Optional(
        Type.Integer({
          minimum: MIN_SEARCH_LIMIT,
          maximum: MAX_SEARCH_LIMIT,
          description: `Maximum number of results to return (${MIN_SEARCH_LIMIT}–${MAX_SEARCH_LIMIT}, default ${DEFAULT_SEARCH_LIMIT}).`,
        }),
      ),
      engine: Type.Optional(
        Type.String({
          description:
            "Optional engine allowlist: 'auto' (default, multi-engine fallback across bing/duckduckgo/baidu), 'bing', 'duckduckgo', 'baidu', or 'hackernews'.",
        }),
      ),
    }),
    replay: 'safe',
    execute: async ({query, limit = DEFAULT_SEARCH_LIMIT, engine = 'auto'}, _api, context) => {
      event('tool');
      const run = await executeWebSearch(
        {query, limit, engine: engine as SearchEngineOption, abortSignal: context.abortSignal},
        deps,
      );
      if (run.usedEngine && run.results.length > 0) {
        return {output: [{type: 'text', text: formatSearchResults(query.trim(), run.usedEngine, run.results)}]};
      }
      return {
        output: [
          {
            type: 'text',
            text: `未找到与 "${query.trim()}" 相关的搜索结果（已尝试引擎：${run.attemptedEngines.join(', ')}）。`,
          },
        ],
      };
    },
  });

  const webFetch = defineTool({
    name: 'web_fetch',
    description:
      'Fetch a public http/https webpage with SSRF protection, convert HTML to clean Markdown via Defuddle + linkedom, and paginate long pages using offset/maxChars. If the page returns HTTP 401/403/429, a bot challenge, or an empty/JS-only SPA body, this tool returns a structured fallback_suggested hint recommending an alternate public source.',
    parameters: Type.Object({
      url: Type.String({
        minLength: 1,
        maxLength: MAX_FETCH_URL_LENGTH,
        description: 'Public http:// or https:// URL to fetch.',
      }),
      offset: Type.Optional(
        Type.Integer({
          minimum: 0,
          description: 'Unicode character offset for paginating long content (default 0).',
        }),
      ),
      maxChars: Type.Optional(
        Type.Integer({
          minimum: MIN_FETCH_MAX_CHARS,
          maximum: MAX_FETCH_MAX_CHARS,
          description: `Maximum Unicode characters to return (${MIN_FETCH_MAX_CHARS}–${MAX_FETCH_MAX_CHARS}, default ${DEFAULT_FETCH_MAX_CHARS}).`,
        }),
      ),
    }),
    replay: 'safe',
    execute: async ({url, offset = 0, maxChars = DEFAULT_FETCH_MAX_CHARS}, _api, context) => {
      event('tool');

      if (!Number.isInteger(offset) || offset < 0) {
        throw new Error('offset 必须为大于等于 0 的整数');
      }
      if (!Number.isInteger(maxChars) || maxChars < MIN_FETCH_MAX_CHARS || maxChars > MAX_FETCH_MAX_CHARS) {
        throw new Error(`maxChars 必须为 ${MIN_FETCH_MAX_CHARS}–${MAX_FETCH_MAX_CHARS} 的整数`);
      }

      validateFetchUrlSyntax(url);
      if (deps?.offline) {
        throw new Error('Offline mode blocks outbound network');
      }

      const injectedFetch = deps?.fetch;
      const lookupFn = getLookup(deps);
      const fetchHeaders: Record<string, string> = {
        'user-agent': BROWSER_USER_AGENT,
        accept: 'text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.9,*/*;q=0.5',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      };

      const fetchOutcome = await withTimeoutSignal(
        fetchTimeoutMs,
        context.abortSignal,
        '网页抓取',
        async signal => {
          let currentUrl = url;
          let response: Response;
          let finalUrl: string;

          for (let redirectCount = 0; ; redirectCount++) {
            const {url: validatedUrl, pinnedAddress} = await validateAndResolveFetchUrl(currentUrl, lookupFn, signal);
            const res = injectedFetch
              ? await injectedFetch(validatedUrl.toString(), {
                  method: 'GET',
                  redirect: 'manual',
                  signal,
                  headers: fetchHeaders,
                })
              : await fetchPinnedHttpResponse(validatedUrl, pinnedAddress, fetchHeaders, signal);

            if (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308) {
              const location = res.headers.get('location');
              await res.body?.cancel().catch(() => {});
              if (!location) {
                throw new Error(`收到重定向状态码 HTTP ${res.status}，但缺少 Location 响应头`);
              }
              if (redirectCount >= maxRedirects) {
                throw new Error(`重定向次数超过上限（${maxRedirects} 次）`);
              }
              try {
                currentUrl = new URL(location, validatedUrl).toString();
              } catch {
                throw new Error(`重定向目标 URL 无效：${location}`);
              }
              continue;
            }

            response = res;
            finalUrl = validatedUrl.toString();
            break;
          }

          const contentType = response.headers.get('content-type') ?? '';

          // Check HTTP status fallback conditions first (401/403/429 and Cloudflare 503)
          const preBodyFallback = detectHttpStatusFallback(response.status, response.headers, finalUrl);
          if (preBodyFallback) {
            await response.body?.cancel().catch(() => {});
            return {kind: 'fallback' as const, fallback: preBodyFallback};
          }

          if (response.status === 503) {
            let sample = '';
            try {
              sample = await readResponseTextBounded(response, Math.min(maxResponseBytes, 65_536), contentType, signal);
            } catch {
              // Ignore sample read errors on 503
            }
            const challengeFallback = detectHttpStatusFallback(response.status, response.headers, finalUrl, sample);
            if (challengeFallback) {
              return {kind: 'fallback' as const, fallback: challengeFallback};
            }
            throw new Error(`网页抓取失败：HTTP 503 (${finalUrl})`);
          }

          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`网页抓取失败：HTTP ${response.status} (${finalUrl})`);
          }

          if (!isSupportedTextContentType(contentType)) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`不支持的响应内容类型：${contentType}（仅支持 HTML/文本/Markdown/JSON）`);
          }

          const rawBody = await readResponseTextBounded(response, maxResponseBytes, contentType, signal);
          return {
            kind: 'body' as const,
            finalUrl,
            status: response.status,
            headers: response.headers,
            contentType,
            rawBody,
          };
        },
      );

      if (fetchOutcome.kind === 'fallback') {
        return {output: [{type: 'text', text: JSON.stringify(fetchOutcome.fallback)}]};
      }

      const {finalUrl, status, headers, contentType, rawBody} = fetchOutcome;

      let title = '';
      let author = '';
      let published = '';
      let content: string;

      if (isHtmlContent(contentType, rawBody)) {
        const extracted = await extractReadableMarkdown(rawBody, finalUrl);
        const htmlFallback = detectHtmlFallback(
          rawBody,
          extracted.content,
          headers,
          status,
          finalUrl,
        );
        if (htmlFallback) {
          return {output: [{type: 'text', text: JSON.stringify(htmlFallback)}]};
        }
        title = extracted.title;
        author = extracted.author;
        published = extracted.published;
        content = extracted.content;
      } else {
        const mime = contentType.split(';', 1)[0].trim().toLowerCase();
        if (mime === 'application/json' || mime.endsWith('+json')) {
          try {
            content = JSON.stringify(JSON.parse(rawBody), null, 2);
          } catch {
            content = rawBody.trim();
          }
        } else {
          content = normalizeMarkdown(rawBody);
        }
        if (!content.replace(/\s+/g, '')) {
          const emptyFallback: FetchFallbackHint = {
            status: 'fallback_suggested',
            reason: 'empty_body',
            httpStatus: status,
            url: finalUrl,
            suggestedAction: 'try_alternate_source',
            hint: '响应正文为空，请改用其他公开来源。',
          };
          return {output: [{type: 'text', text: JSON.stringify(emptyFallback)}]};
        }
      }

      const page = paginateText(content, offset, maxChars);
      const headerLines: string[] = [`URL: ${finalUrl}`];
      if (title) headerLines.push(`标题: ${title}`);
      if (author) headerLines.push(`作者: ${author}`);
      if (published) headerLines.push(`发布时间: ${published}`);

      if (page.start >= page.total) {
        return {
          output: [
            {
              type: 'text',
              text: `${headerLines.join('\n')}\n\n（已到网页内容末尾，共 ${page.total} 字符）`,
            },
          ],
        };
      }

      const footer =
        page.hasMore || page.start > 0
          ? `\n\n[网页内容片段：第 ${page.start}–${page.end} 字符，共 ${page.total} 字符${
              page.hasMore ? `；可传 offset=${page.end} 继续读取` : '，已到末尾'
            }]`
          : '';

      return {
        output: [
          {
            type: 'text',
            text: `${headerLines.join('\n')}\n\n${page.chunk}${footer}`,
          },
        ],
      };
    },
  });

  return [webSearch, webFetch] as const;
}
