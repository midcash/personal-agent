import assert from 'node:assert/strict';
import http from 'node:http';
import {describe, test} from 'node:test';
import zlib from 'node:zlib';
import type {ToolExecutionApi} from '@earendil-works/pi-durable';
import {createAgentExtension} from '../durable_mvp/agent.ts';
import {
  decodeBingUrl,
  decodeDuckDuckGoUrl,
  fetchPinnedHttpResponse,
  isBlockedIp,
  parseBaiduResults,
  parseBingResults,
  parseDuckDuckGoResults,
  parseHackerNewsResults,
  validateAndResolveFetchUrl,
  validateFetchUrlSyntax,
  webTools,
  type FetchFallbackHint,
  type LookupFn,
  type WebToolsDeps,
} from '../durable_mvp/web-tools.ts';

const PUBLIC_LOOKUP: LookupFn = async hostname => {
  if (hostname === 'internal-dns.example.com') {
    return [
      {address: '93.184.216.34', family: 4},
      {address: '127.0.0.1', family: 4},
    ];
  }
  if (hostname === 'meta-dns.example.com') {
    return [{address: '169.254.169.254', family: 4}];
  }
  if (hostname === 'lan-dns.example.com') {
    return [{address: '192.168.1.50', family: 4}];
  }
  if (hostname === 'ipv6-ula.example.com') {
    return [{address: 'fd00:ec2::254', family: 6}];
  }
  return [{address: '93.184.216.34', family: 4}];
};

function makeContext(signal?: AbortSignal) {
  return {abortSignal: signal ?? new AbortController().signal} as unknown as Parameters<
    ReturnType<typeof webTools>[0]['execute']
  >[2];
}

const DUMMY_API = {
  conversationId: 'conv-test',
  taskId: 'task-test',
  callId: 'call-test',
} as unknown as ToolExecutionApi;

function getTools(deps?: WebToolsDeps) {
  const events: string[] = [];
  const [webSearch, webFetch] = webTools(kind => events.push(kind), deps);
  assert.equal(webSearch.name, 'web_search');
  assert.equal(webFetch.name, 'web_fetch');
  return {webSearch, webFetch, events};
}

function textFromResult(result: {output?: ReadonlyArray<{type: string; text?: string}>}): string {
  return (result.output ?? [])
    .filter(block => block.type === 'text')
    .map(block => block.text ?? '')
    .join('\n');
}

describe('web_search URL decoding and HTML/JSON parsers', () => {
  test('decodes Bing base64url redirect links and parses Bing HTML results', () => {
    const target = 'https://nodejs.org/en/blog/release/v22.19.0';
    const encoded = 'a1' + Buffer.from(target, 'utf8').toString('base64url');
    const ckUrl = `https://www.bing.com/ck/a?!&&p=abc&u=${encoded}&ntb=1`;
    assert.equal(decodeBingUrl(ckUrl), target);

    const html = `
      <html><body><ol id="b_results">
        <li class="b_algo">
          <h2><a href="${ckUrl}">Node.js 22.19 Release</a></h2>
          <div class="b_caption"><p>Official release notes for Node.js 22.19.</p></div>
        </li>
        <li class="b_algo">
          <h2><a href="${ckUrl}">Duplicate Entry</a></h2>
          <div class="b_caption"><p>Should be deduplicated.</p></div>
        </li>
        <li class="b_algo">
          <h2><a href="https://example.org/docs">Example Docs</a></h2>
          <div class="b_caption"><p>Second unique result.</p></div>
        </li>
      </ol></body></html>
    `;
    const results = parseBingResults(html, 5);
    assert.equal(results.length, 2);
    assert.equal(results[0].url, target);
    assert.equal(results[0].title, 'Node.js 22.19 Release');
    assert.match(results[0].snippet, /Official release notes/);
    assert.equal(results[1].url, 'https://example.org/docs');
  });

  test('decodes DuckDuckGo uddg redirects and parses HTML results', () => {
    const ddgHref = '//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fguide&rut=123';
    assert.equal(decodeDuckDuckGoUrl(ddgHref), 'https://example.com/guide');

    const html = `
      <html><body>
        <div class="result">
          <a class="result__a" href="${ddgHref}">Guide Title</a>
          <a class="result__snippet">Helpful summary text.</a>
        </div>
      </body></html>
    `;
    const results = parseDuckDuckGoResults(html, 5);
    assert.equal(results.length, 1);
    assert.equal(results[0].url, 'https://example.com/guide');
    assert.equal(results[0].title, 'Guide Title');
    assert.equal(results[0].snippet, 'Helpful summary text.');
  });

  test('parses Baidu results preferring canonical mu URL when present', () => {
    const html = `
      <html><body><div id="content_left">
        <div class="c-container" mu="https://zh.example.com/article">
          <h3><a href="http://www.baidu.com/link?url=opaque123">中文测试文章</a></h3>
          <div class="c-abstract">这是一段百度摘要内容。</div>
        </div>
      </div></body></html>
    `;
    const results = parseBaiduResults(html, 5);
    assert.equal(results.length, 1);
    assert.equal(results[0].url, 'https://zh.example.com/article');
    assert.equal(results[0].title, '中文测试文章');
    assert.match(results[0].snippet, /百度摘要/);
  });

  test('parses Hacker News Algolia JSON results with item fallback URL', () => {
    const json = JSON.stringify({
      hits: [
        {
          objectID: '12345',
          title: 'Show HN: Pure Node Tool',
          url: null,
          author: 'alice',
          points: 99,
          num_comments: 42,
          created_at: '2026-11-06T08:00:00Z',
        },
      ],
    });
    const results = parseHackerNewsResults(json, 5);
    assert.equal(results.length, 1);
    assert.equal(results[0].url, 'https://news.ycombinator.com/item?id=12345');
    assert.match(results[0].snippet, /99 points/);
  });
});

describe('web_search tool execution and bounds', () => {
  test('falls back across engines in auto mode and records tool event', async () => {
    const visited: string[] = [];
    const mockFetch: typeof globalThis.fetch = async input => {
      const url = String(input);
      visited.push(url);
      if (url.includes('bing.com')) {
        return new Response('temporary error', {status: 503});
      }
      if (url.includes('duckduckgo.com')) {
        return new Response(
          `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2F1">Fallback Hit</a><span class="result__snippet">Found via DDG.</span></div>`,
          {status: 200, headers: {'content-type': 'text/html; charset=utf-8'}},
        );
      }
      throw new Error('unexpected URL: ' + url);
    };

    const {webSearch, events} = getTools({fetch: mockFetch});
    const result = await webSearch.execute(
      {query: 'typescript tips', limit: 3, engine: 'auto'},
      DUMMY_API,
      makeContext(),
    );
    const text = textFromResult(result);
    assert.deepEqual(events, ['tool']);
    assert.equal(visited.length, 2);
    assert.match(visited[0], /bing\.com/);
    assert.match(visited[1], /duckduckgo\.com/);
    assert.match(text, /引擎：duckduckgo/);
    assert.match(text, /Fallback Hit/);
    assert.match(text, /https:\/\/docs\.example\.com\/1/);
    assert.match(text, /Found via DDG\./);
  });

  test('fails fast on offline network blocker without retrying other engines', async () => {
    let calls = 0;
    const mockFetch: typeof globalThis.fetch = async () => {
      calls++;
      throw new Error('Offline mode blocks outbound network');
    };
    const {webSearch} = getTools({fetch: mockFetch});
    await assert.rejects(
      () => webSearch.execute({query: 'hello'}, DUMMY_API, makeContext()),
      /Offline mode blocks outbound network/,
    );
    assert.equal(calls, 1);
  });

  test('surfaces engine errors instead of reporting empty when some engines errored and others returned empty', async () => {
    const mockFetch: typeof globalThis.fetch = async input => {
      const url = String(input);
      if (url.includes('bing.com')) {
        return new Response('service unavailable', {status: 503});
      }
      return new Response('<html><body></body></html>', {
        status: 200,
        headers: {'content-type': 'text/html; charset=utf-8'},
      });
    };
    const {webSearch} = getTools({fetch: mockFetch});
    await assert.rejects(
      () => webSearch.execute({query: 'rare query', engine: 'auto'}, DUMMY_API, makeContext()),
      /网页搜索失败.*bing: HTTP 503/,
    );

    const allEmptyFetch: typeof globalThis.fetch = async () =>
      new Response('<html><body></body></html>', {
        status: 200,
        headers: {'content-type': 'text/html; charset=utf-8'},
      });
    const {webSearch: emptySearch} = getTools({fetch: allEmptyFetch});
    const res = await emptySearch.execute({query: 'rare query', engine: 'auto'}, DUMMY_API, makeContext());
    assert.match(textFromResult(res), /未找到与 "rare query" 相关的搜索结果/);
  });

  test('enforces query length, limit range, engine allowlist, and timeout', async () => {
    const hangingFetch: typeof globalThis.fetch = async (_input, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
      });
    };
    const {webSearch} = getTools({fetch: hangingFetch, searchTimeoutMs: 40});

    await assert.rejects(
      () => webSearch.execute({query: '   '}, DUMMY_API, makeContext()),
      /不能为空/,
    );
    await assert.rejects(
      () => webSearch.execute({query: 'a'.repeat(301)}, DUMMY_API, makeContext()),
      /过长/,
    );
    await assert.rejects(
      () => webSearch.execute({query: 'node', limit: 0}, DUMMY_API, makeContext()),
      /limit/,
    );
    await assert.rejects(
      () => webSearch.execute({query: 'node', limit: 11}, DUMMY_API, makeContext()),
      /limit/,
    );
    await assert.rejects(
      () => webSearch.execute({query: 'node', engine: 'google'}, DUMMY_API, makeContext()),
      /不支持的搜索引擎/,
    );
    await assert.rejects(
      () => webSearch.execute({query: 'node', engine: 'bing'}, DUMMY_API, makeContext()),
      /超时/,
    );
  });
});

describe('SSRF protection and URL validation', () => {
  test('blocks private, loopback, link-local, metadata, CGNAT, and mapped IPv6 addresses while allowing public IPs', () => {
    const blocked = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.100.100.200',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:7f00:1',
      '64:ff9b::127.0.0.1',
      '2002:7f00:0001::1',
      'fc00::1',
      'fd00:ec2::254',
      'fe80::1',
      'fe80::1%eth0',
      'ff02::1',
    ];
    for (const ip of blocked) {
      assert.equal(isBlockedIp(ip), true, `expected ${ip} to be blocked`);
    }

    const allowed = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '172.32.0.1',
      '100.63.255.255',
      '2606:2800:220:1:248:1893:25c8:1946',
      '::ffff:93.184.216.34',
    ];
    for (const ip of allowed) {
      assert.equal(isBlockedIp(ip), false, `expected ${ip} to be allowed`);
    }
  });

  test('rejects non-http(s) protocols, credentials, localhost, internal suffixes, and numeric loopback literals', () => {
    const badUrls: ReadonlyArray<readonly [string, RegExp]> = [
      ['file:///etc/passwd', /仅允许 http\/https 协议/],
      ['javascript:alert(1)', /仅允许 http\/https 协议/],
      ['data:text/html,<h1>hi</h1>', /仅允许 http\/https 协议/],
      ['ftp://example.com/file.txt', /仅允许 http\/https 协议/],
      ['https://user:pass@example.com/secret', /不允许在 URL 中携带认证凭据/],
      ['http://localhost:8765/', /禁止访问本机或内网域名/],
      ['http://sub.localhost/', /禁止访问本机或内网域名/],
      ['http://localhost./', /禁止访问本机或内网域名/],
      ['http://metadata.google.internal/computeMetadata/v1/', /禁止访问本机或内网域名/],
      ['http://myhost.local/', /禁止访问本机或内网域名/],
      ['http://127.0.0.1:8765/', /禁止访问私网、环回、链路本地或元数据 IP/],
      ['http://[::1]:8765/', /禁止访问私网、环回、链路本地或元数据 IP/],
      ['http://2130706433/', /禁止访问私网、环回、链路本地或元数据 IP/],
      ['http://0x7f000001/', /禁止访问私网、环回、链路本地或元数据 IP/],
      ['http://169.254.169.254/latest/meta-data/', /禁止访问私网、环回、链路本地或元数据 IP/],
    ];
    for (const [bad, pattern] of badUrls) {
      assert.throws(() => validateFetchUrlSyntax(bad), pattern, `expected ${bad} to match ${pattern}`);
    }
  });

  test('rejects DNS names resolving to private/loopback/metadata IPs before calling fetch', async () => {
    let fetchCalls = 0;
    const mockFetch: typeof globalThis.fetch = async () => {
      fetchCalls++;
      return new Response('should never run');
    };
    const {webFetch} = getTools({fetch: mockFetch, lookup: PUBLIC_LOOKUP});

    for (const host of [
      'https://internal-dns.example.com/',
      'https://meta-dns.example.com/',
      'https://lan-dns.example.com/',
      'https://ipv6-ula.example.com/',
    ]) {
      await assert.rejects(
        () => webFetch.execute({url: host}, DUMMY_API, makeContext()),
        /SSRF/,
      );
    }
    assert.equal(fetchCalls, 0);
  });

  test('validates redirect targets so 302 to localhost/metadata/private DNS cannot bypass SSRF', async () => {
    const fetchedUrls: string[] = [];
    const mockFetch: typeof globalThis.fetch = async input => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url === 'https://public.example.com/to-meta') {
        return new Response(null, {
          status: 302,
          headers: {location: 'http://169.254.169.254/latest/meta-data/'},
        });
      }
      if (url === 'https://public.example.com/to-lan-dns') {
        return new Response(null, {
          status: 302,
          headers: {location: 'https://lan-dns.example.com/admin'},
        });
      }
      if (url === 'https://public.example.com/to-public') {
        return new Response(null, {
          status: 301,
          headers: {location: '/final-page'},
        });
      }
      if (url === 'https://public.example.com/final-page') {
        return new Response(
          '<html><head><title>Final</title></head><body><article><h1>Final Page</h1><p>Public redirect landed safely with readable content.</p></article></body></html>',
          {status: 200, headers: {'content-type': 'text/html; charset=utf-8'}},
        );
      }
      throw new Error('unexpected URL: ' + url);
    };

    const {webFetch} = getTools({fetch: mockFetch, lookup: PUBLIC_LOOKUP});

    await assert.rejects(
      () => webFetch.execute({url: 'https://public.example.com/to-meta'}, DUMMY_API, makeContext()),
      /SSRF/,
    );
    await assert.rejects(
      () => webFetch.execute({url: 'https://public.example.com/to-lan-dns'}, DUMMY_API, makeContext()),
      /SSRF/,
    );
    assert.deepEqual(fetchedUrls, [
      'https://public.example.com/to-meta',
      'https://public.example.com/to-lan-dns',
    ]);

    const ok = await webFetch.execute(
      {url: 'https://public.example.com/to-public'},
      DUMMY_API,
      makeContext(),
    );
    const text = textFromResult(ok);
    assert.match(text, /URL: https:\/\/public\.example\.com\/final-page/);
    assert.match(text, /Public redirect landed safely/);
  });

  test('rejects excessive redirect chains', async () => {
    const mockFetch: typeof globalThis.fetch = async input => {
      const url = new URL(String(input));
      const step = Number(url.searchParams.get('step') ?? '0');
      return new Response(null, {
        status: 302,
        headers: {location: `https://public.example.com/loop?step=${step + 1}`},
      });
    };
    const {webFetch} = getTools({fetch: mockFetch, lookup: PUBLIC_LOOKUP, maxRedirects: 2});
    await assert.rejects(
      () => webFetch.execute({url: 'https://public.example.com/loop?step=0'}, DUMMY_API, makeContext()),
      /重定向次数超过上限/,
    );
  });

  test('validateAndResolveFetchUrl returns validated URL and pinned IP', async () => {
    const ac = new AbortController();
    const resolved = await validateAndResolveFetchUrl('https://public.example.com/docs', PUBLIC_LOOKUP, ac.signal);
    assert.equal(resolved.url.toString(), 'https://public.example.com/docs');
    assert.deepEqual(resolved.pinnedAddress, {address: '93.184.216.34', family: 4});
  });

  test('fetchPinnedHttpResponse connects directly to pinned IP without re-resolving DNS, preserves Host, decodes gzip, and keeps redirects manual', async () => {
    const observedHosts: string[] = [];
    const server = http.createServer((req, res) => {
      observedHosts.push(req.headers.host ?? '');
      if (req.url === '/article') {
        const html = '<html><head><title>Pinned</title></head><body><main><p>Pinned IP body ok.</p></main></body></html>';
        const gzipped = zlib.gzipSync(Buffer.from(html, 'utf8'));
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-encoding': 'gzip',
          'content-length': String(gzipped.byteLength),
        });
        res.end(gzipped);
        return;
      }
      if (req.url === '/redirect') {
        res.writeHead(302, {location: 'http://169.254.169.254/latest/meta-data/'});
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const port = address.port;

    try {
      // Unresolvable synthetic domain proves Node connects via pinnedAddress instead of re-resolving DNS.
      const articleUrl = new URL(`http://nonexistent-pinned.invalid:${port}/article`);
      const ac = new AbortController();
      const res = await fetchPinnedHttpResponse(
        articleUrl,
        {address: '127.0.0.1', family: 4},
        {'user-agent': 'pinned-test'},
        ac.signal,
      );
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.match(body, /Pinned IP body ok\./);

      const redirectUrl = new URL(`http://nonexistent-pinned.invalid:${port}/redirect`);
      const redirectRes = await fetchPinnedHttpResponse(
        redirectUrl,
        {address: '127.0.0.1', family: 4},
        {'user-agent': 'pinned-test'},
        ac.signal,
      );
      assert.equal(redirectRes.status, 302);
      assert.equal(redirectRes.headers.get('location'), 'http://169.254.169.254/latest/meta-data/');

      assert.deepEqual(observedHosts, [
        `nonexistent-pinned.invalid:${port}`,
        `nonexistent-pinned.invalid:${port}`,
      ]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('web_fetch Markdown extraction, pagination, limits, and fallback hints', () => {
  test('extracts clean Markdown via real Defuddle + linkedom and paginates with offset/maxChars', async () => {
    const longParagraph = '这是一段用于验证分页与 Defuddle Markdown 提取的正文内容。'.repeat(25);
    const html = `
      <!doctype html>
      <html>
        <head><title>测试文章标题</title></head>
        <body>
          <header><nav><a href="/home">首页导航</a><a href="/ads">广告位</a></nav></header>
          <main>
            <article>
              <h1>核心章节</h1>
              <p>查看 <a href="/details">详情页</a> 了解 <strong>重点</strong>。</p>
              <p>${longParagraph}</p>
            </article>
          </main>
          <footer>版权所有 2026</footer>
        </body>
      </html>
    `;
    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(html, {status: 200, headers: {'content-type': 'text/html; charset=utf-8'}});

    const {webFetch, events} = getTools({fetch: mockFetch, lookup: PUBLIC_LOOKUP});
    const first = textFromResult(
      await webFetch.execute(
        {url: 'https://public.example.com/post', offset: 0, maxChars: 250},
        DUMMY_API,
        makeContext(),
      ),
    );
    assert.deepEqual(events, ['tool']);
    assert.match(first, /标题: 测试文章标题/);
    assert.match(first, /\[详情页\]\(https:\/\/public\.example\.com\/details\)/);
    assert.match(first, /\*\*重点\*\*/);
    assert.doesNotMatch(first, /广告位/);
    assert.match(first, /可传 offset=250 继续读取/);

    const second = textFromResult(
      await webFetch.execute(
        {url: 'https://public.example.com/post', offset: 250, maxChars: 5000},
        DUMMY_API,
        makeContext(),
      ),
    );
    assert.match(second, /第 250–/);
    assert.match(second, /已到末尾/);

    const pastEnd = textFromResult(
      await webFetch.execute(
        {url: 'https://public.example.com/post', offset: 99999, maxChars: 500},
        DUMMY_API,
        makeContext(),
      ),
    );
    assert.match(pastEnd, /已到网页内容末尾/);
  });

  test('returns structured ego_browser fallback hint on HTTP 401, 403, 429, Cloudflare challenge, and JS-only SPA', async () => {
    const cases: Array<{
      name: string;
      response: () => Response;
      expectedReason: FetchFallbackHint['reason'];
      expectedStatus: number;
    }> = [
      {
        name: 'HTTP 401 unauthorized',
        response: () => new Response('Unauthorized', {status: 401}),
        expectedReason: 'http_unauthorized',
        expectedStatus: 401,
      },
      {
        name: 'HTTP 403 forbidden',
        response: () => new Response('Forbidden', {status: 403}),
        expectedReason: 'http_forbidden',
        expectedStatus: 403,
      },
      {
        name: 'HTTP 429 rate limited',
        response: () => new Response('Too Many Requests', {status: 429}),
        expectedReason: 'http_rate_limited',
        expectedStatus: 429,
      },
      {
        name: 'Cloudflare challenge 503',
        response: () =>
          new Response(
            '<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script></body></html>',
            {status: 503, headers: {'content-type': 'text/html', 'cf-mitigated': 'challenge'}},
          ),
        expectedReason: 'bot_challenge',
        expectedStatus: 503,
      },
      {
        name: 'Cloudflare challenge 200',
        response: () =>
          new Response(
            '<html><head><title>Just a moment...</title></head><body><div id="cf-browser-verification">Checking your browser before accessing...</div></body></html>',
            {status: 200, headers: {'content-type': 'text/html'}},
          ),
        expectedReason: 'bot_challenge',
        expectedStatus: 200,
      },
      {
        name: 'JS-only SPA shell',
        response: () =>
          new Response(
            '<!doctype html><html><head><title>App</title></head><body><noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div><script src="/bundle.js"></script></body></html>',
            {status: 200, headers: {'content-type': 'text/html'}},
          ),
        expectedReason: 'js_required_spa',
        expectedStatus: 200,
      },
      {
        name: 'Empty HTML body',
        response: () =>
          new Response('<html><head><title>Blank</title></head><body></body></html>', {
            status: 200,
            headers: {'content-type': 'text/html'},
          }),
        expectedReason: 'empty_body',
        expectedStatus: 200,
      },
    ];

    for (const c of cases) {
      const {webFetch} = getTools({
        fetch: async () => c.response(),
        lookup: PUBLIC_LOOKUP,
      });
      const res = await webFetch.execute({url: 'https://public.example.com/protected'}, DUMMY_API, makeContext());
      const parsed = JSON.parse(textFromResult(res)) as FetchFallbackHint;
      assert.equal(parsed.status, 'fallback_suggested', c.name);
      assert.equal(parsed.reason, c.expectedReason, c.name);
      assert.equal(parsed.httpStatus, c.expectedStatus, c.name);
      assert.equal(parsed.suggestedTool, 'ego_browser', c.name);
      assert.match(parsed.hint, /ego_browser/, c.name);
    }
  });

  test('does not false-positive fallback on normal long articles mentioning Cloudflare, CAPTCHA, or challenge-platform snippets', async () => {
    const prose =
      'Cloudflare and CAPTCHA systems are widely discussed in web security architecture. ' +
      'For example, challenge pages often load scripts from /cdn-cgi/challenge-platform/ or set cf-browser-verification markers. ' +
      'This technical blog post explains how modern CDNs mitigate DDoS attacks while preserving fast page loads for legitimate users. '.repeat(6);
    const html = `<html><head><title>Web Security Overview</title></head><body><article><h1>Web Security Overview</h1><p>${prose}</p></article></body></html>`;
    const {webFetch} = getTools({
      fetch: async () => new Response(html, {status: 200, headers: {'content-type': 'text/html'}}),
      lookup: PUBLIC_LOOKUP,
    });
    const text = textFromResult(
      await webFetch.execute({url: 'https://public.example.com/security'}, DUMMY_API, makeContext()),
    );
    assert.match(text, /Web Security Overview/);
    assert.doesNotMatch(text, /fallback_suggested/);

    // Explicit cf-mitigated: challenge header must still trigger bot_challenge unconditionally.
    const {webFetch: cfHeaderFetch} = getTools({
      fetch: async () =>
        new Response(html, {
          status: 200,
          headers: {'content-type': 'text/html', 'cf-mitigated': 'challenge'},
        }),
      lookup: PUBLIC_LOOKUP,
    });
    const fallback = JSON.parse(
      textFromResult(
        await cfHeaderFetch.execute({url: 'https://public.example.com/security'}, DUMMY_API, makeContext()),
      ),
    ) as FetchFallbackHint;
    assert.equal(fallback.status, 'fallback_suggested');
    assert.equal(fallback.reason, 'bot_challenge');
  });

  test('rejects oversize responses by Content-Length and by streamed byte limit', async () => {
    const {webFetch: fetchByHeader} = getTools({
      fetch: async () =>
        new Response('small', {
          status: 200,
          headers: {'content-type': 'text/plain', 'content-length': '999999'},
        }),
      lookup: PUBLIC_LOOKUP,
      maxResponseBytes: 1024,
    });
    await assert.rejects(
      () => fetchByHeader.execute({url: 'https://public.example.com/big-header'}, DUMMY_API, makeContext()),
      /响应体过大/,
    );

    const {webFetch: fetchByStream} = getTools({
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(600).fill(65));
            controller.enqueue(new Uint8Array(600).fill(66));
            controller.close();
          },
        });
        return new Response(stream, {status: 200, headers: {'content-type': 'text/plain'}});
      },
      lookup: PUBLIC_LOOKUP,
      maxResponseBytes: 1024,
    });
    await assert.rejects(
      () => fetchByStream.execute({url: 'https://public.example.com/big-stream'}, DUMMY_API, makeContext()),
      /响应体过大/,
    );
  });

  test('rejects timed-out headers and stalled streaming bodies', async () => {
    const {webFetch: hangingHeaders} = getTools({
      fetch: async (_input, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
        }),
      lookup: PUBLIC_LOOKUP,
      fetchTimeoutMs: 40,
    });
    await assert.rejects(
      () => hangingHeaders.execute({url: 'https://public.example.com/hang'}, DUMMY_API, makeContext()),
      /超时/,
    );

    const {webFetch: stalledBody} = getTools({
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('<html><body>partial'));
            // Never closes -> triggers timeout while reading stream
          },
        });
        return new Response(stream, {status: 200, headers: {'content-type': 'text/html'}});
      },
      lookup: PUBLIC_LOOKUP,
      fetchTimeoutMs: 50,
    });
    await assert.rejects(
      () => stalledBody.execute({url: 'https://public.example.com/stall'}, DUMMY_API, makeContext()),
      /超时/,
    );
  });

  test('rejects unsupported binary content types cleanly', async () => {
    const {webFetch} = getTools({
      fetch: async () =>
        new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
          status: 200,
          headers: {'content-type': 'application/pdf'},
        }),
      lookup: PUBLIC_LOOKUP,
    });
    await assert.rejects(
      () => webFetch.execute({url: 'https://public.example.com/doc.pdf'}, DUMMY_API, makeContext()),
      /不支持的响应内容类型/,
    );
  });

  test('offline flag blocks both web_search and web_fetch before DNS or fetch', async () => {
    let fetchCalls = 0;
    let lookupCalls = 0;
    const {webSearch, webFetch} = getTools({
      offline: true,
      fetch: async () => {
        fetchCalls++;
        return new Response('should never run');
      },
      lookup: async () => {
        lookupCalls++;
        return [{address: '93.184.216.34', family: 4}];
      },
    });
    await assert.rejects(
      () => webSearch.execute({query: 'offline test'}, DUMMY_API, makeContext()),
      /Offline mode blocks outbound network/,
    );
    await assert.rejects(
      () => webFetch.execute({url: 'https://public.example.com/page'}, DUMMY_API, makeContext()),
      /Offline mode blocks outbound network/,
    );
    assert.equal(fetchCalls, 0);
    assert.equal(lookupCalls, 0);
  });

  test('createAgentExtension top-level offline: true is fail-closed and cannot be overridden by webDeps/egoDeps', async () => {
    let fetchCalls = 0;
    let lookupCalls = 0;
    let runnerCalls = 0;
    const ext = createAgentExtension(() => {}, undefined, {
      offline: true,
      webDeps: {
        offline: false,
        fetch: async () => {
          fetchCalls++;
          return new Response('should never run');
        },
        lookup: async () => {
          lookupCalls++;
          return [{address: '93.184.216.34', family: 4}];
        },
      },
      egoDeps: {
        offline: false,
        runner: async () => {
          runnerCalls++;
          return {exitCode: 0, stdout: '', stderr: ''};
        },
      },
    });

    const tools = ext.tools ?? [];
    const searchTool = tools.find(t => t.name === 'web_search');
    const fetchTool = tools.find(t => t.name === 'web_fetch');
    const egoTool = tools.find(t => t.name === 'ego_browser');
    assert.ok(searchTool && fetchTool && egoTool);

    await assert.rejects(
      () => (searchTool.execute as (a: unknown, b: unknown, c: unknown) => Promise<unknown>)({query: 'test'}, DUMMY_API, makeContext()),
      /Offline mode blocks outbound network/,
    );
    await assert.rejects(
      () => (fetchTool.execute as (a: unknown, b: unknown, c: unknown) => Promise<unknown>)({url: 'https://example.com'}, DUMMY_API, makeContext()),
      /Offline mode blocks outbound network/,
    );
    await assert.rejects(
      () =>
        (egoTool.execute as (a: unknown, b: unknown, c: unknown) => Promise<unknown>)(
          {action: 'open', url: 'https://example.com'},
          DUMMY_API,
          makeContext(),
        ),
      /Offline mode/i,
    );
    assert.equal(fetchCalls, 0);
    assert.equal(lookupCalls, 0);
    assert.equal(runnerCalls, 0);
  });
});
