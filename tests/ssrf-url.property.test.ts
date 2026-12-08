import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import fc from 'fast-check';
import {buildEgoScript, validateEgoInput, validateEgoUrl, validateEgoUrlWithDns} from '../durable_mvp/ego-tool.ts';
import {
  BLOCKED_HOSTNAMES,
  BLOCKED_HOST_SUFFIXES,
  CLOUD_METADATA_HOSTNAMES,
  isBlockedIp,
  isBlockedIpv4Octets,
  validateFetchUrlSyntax,
} from '../durable_mvp/web-tools.ts';
import {pbtParams} from './pbt-config.ts';

type Octets = readonly [number, number, number, number];

function formatIpv4(o: Octets): string {
  return `${o[0]}.${o[1]}.${o[2]}.${o[3]}`;
}

function hexWords(o: Octets): [string, string] {
  const hi = ((o[0] << 8) | o[1]).toString(16);
  const lo = ((o[2] << 8) | o[3]).toString(16);
  return [hi, lo];
}

const blockedIpv4Arb: fc.Arbitrary<Octets> = fc.oneof(
  fc.tuple(fc.constant(0), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255})),
  fc.tuple(fc.constant(10), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255})),
  fc.tuple(fc.constant(100), fc.integer({min: 64, max: 127}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255})),
  fc.tuple(fc.constant(127), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255})),
  fc.tuple(fc.constant(169), fc.constant(254), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255})),
  fc.tuple(fc.constant(172), fc.integer({min: 16, max: 31}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255})),
  fc.tuple(fc.constant(192), fc.constant(168), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255})),
  fc.tuple(fc.constant(192), fc.constant(0), fc.constantFrom(0, 2), fc.integer({min: 0, max: 255})),
  fc.tuple(fc.constant(198), fc.constantFrom(18, 19), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255})),
  fc.tuple(fc.constant(198), fc.constant(51), fc.constant(100), fc.integer({min: 0, max: 255})),
  fc.tuple(fc.constant(203), fc.constant(0), fc.constant(113), fc.integer({min: 0, max: 255})),
  fc.tuple(fc.integer({min: 224, max: 255}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255})),
);

const anyIpv4Arb: fc.Arbitrary<Octets> = fc.oneof(
  blockedIpv4Arb,
  fc.tuple(
    fc.integer({min: 0, max: 255}),
    fc.integer({min: 0, max: 255}),
    fc.integer({min: 0, max: 255}),
    fc.integer({min: 0, max: 255}),
  ),
);

// Independently constructed public unicast IPv4 ranges (does NOT call isBlockedIpv4Octets,
// preventing tautological oracle bias that would mask over-blocking regressions).
const publicIpv4Arb: fc.Arbitrary<Octets> = fc.oneof(
  fc.constantFrom<Octets>([1, 1, 1, 1], [8, 8, 8, 8], [9, 9, 9, 9], [93, 184, 216, 34], [151, 101, 1, 69]),
  fc.tuple(fc.integer({min: 1, max: 9}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255}), fc.integer({min: 1, max: 254})),
  fc.tuple(fc.integer({min: 11, max: 99}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255}), fc.integer({min: 1, max: 254})),
  fc.tuple(fc.integer({min: 101, max: 126}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255}), fc.integer({min: 1, max: 254})),
  fc.tuple(fc.integer({min: 128, max: 168}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255}), fc.integer({min: 1, max: 254})),
  fc.tuple(fc.integer({min: 173, max: 191}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255}), fc.integer({min: 1, max: 254})),
  fc.tuple(fc.integer({min: 193, max: 197}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255}), fc.integer({min: 1, max: 254})),
  fc.tuple(fc.integer({min: 204, max: 223}), fc.integer({min: 0, max: 255}), fc.integer({min: 0, max: 255}), fc.integer({min: 1, max: 254})),
);

const metadataIpv4Arb: fc.Arbitrary<Octets> = fc.constantFrom<Octets>(
  [169, 254, 169, 254],
  [100, 100, 100, 200],
);

describe('SSRF, IP, and URL validator property tests', () => {
  test('isBlockedIp agrees with isBlockedIpv4Octets across IPv4-in-IPv6 encodings and case/bracket forms', () => {
    fc.assert(
      fc.property(anyIpv4Arb, fc.boolean(), fc.boolean(), (octets, upper, bracket) => {
        const expected = isBlockedIpv4Octets(octets[0], octets[1], octets[2], octets[3]);
        const v4 = formatIpv4(octets);
        const [hi, lo] = hexWords(octets);

        const equivalentForms = [
          v4,
          `::ffff:${v4}`,
          `::ffff:${hi}:${lo}`,
          `0000:0000:0000:0000:0000:ffff:${hi.padStart(4, '0')}:${lo.padStart(4, '0')}`,
          `::ffff:0:${v4}`,
          `::ffff:0:${hi}:${lo}`,
          `64:ff9b::${v4}`,
          `64:ff9b::${hi}:${lo}`,
          `2002:${hi}:${lo}::1`,
        ];

        for (const form of equivalentForms) {
          let candidate = upper ? form.toUpperCase() : form;
          if (bracket && candidate.includes(':')) candidate = `[${candidate}]`;
          assert.equal(isBlockedIp(candidate), expected, `Mismatch for ${candidate} (base IPv4 ${v4})`);
        }

        // Deprecated IPv4-compatible ::/96 is always blocked regardless of embedded IPv4.
        assert.equal(isBlockedIp(`::${v4}`), true);
      }),
      pbtParams({numRuns: 200, seedOffset: 200}),
    );
  });

  test('isBlockedIp blocks all reserved IPv6 prefixes and fails closed on scoped/malformed inputs', () => {
    const word = fc.integer({min: 0, max: 0xffff}).map(n => n.toString(16));
    const reservedIpv6Arb = fc.oneof(
      // fc00::/7 ULA
      fc.tuple(fc.integer({min: 0xfc00, max: 0xfdff}).map(n => n.toString(16)), word).map(([a, b]) => `${a}::${b}`),
      // fe80::/10 link-local
      fc.tuple(fc.integer({min: 0xfe80, max: 0xfebf}).map(n => n.toString(16)), word).map(([a, b]) => `${a}::${b}`),
      // fec0::/10 site-local
      fc.tuple(fc.integer({min: 0xfec0, max: 0xfeff}).map(n => n.toString(16)), word).map(([a, b]) => `${a}::${b}`),
      // ff00::/8 multicast
      fc.tuple(fc.integer({min: 0xff00, max: 0xffff}).map(n => n.toString(16)), word).map(([a, b]) => `${a}::${b}`),
      // 2001:db8::/32 documentation
      word.map(w => `2001:db8::${w}`),
      // 2001::/32 Teredo
      fc.tuple(word, word).map(([a, b]) => `2001:0:${a}:${b}::1`),
      // 100::/64 discard-only
      word.map(w => `100::${w}`),
      // 64:ff9b:1::/48 NAT64 local-use
      word.map(w => `64:ff9b:1::${w}`),
      // Scoped IPv6 link-local with zone ID
      fc.constantFrom('eth0', 'en0', '1', 'lo').map(zone => `fe80::1%${zone}`),
    );

    fc.assert(
      fc.property(reservedIpv6Arb, ip => {
        assert.equal(isBlockedIp(ip), true, `Expected reserved IPv6 ${ip} to be blocked`);
      }),
      pbtParams({numRuns: 150, seedOffset: 201}),
    );

    const malformedIpArb = fc.oneof(
      fc.constantFrom('', '   ', ':::', '1::2::3', '127.0.0.256', '2001:db8::gggg', 'example.com', '1.2.3'),
      fc.string({minLength: 1, maxLength: 32}).filter(s => !/^[0-9a-fA-F:.\[\]]+$/.test(s)),
    );
    fc.assert(
      fc.property(malformedIpArb, raw => {
        assert.equal(isBlockedIp(raw), true, `Expected malformed input ${JSON.stringify(raw)} to fail closed`);
      }),
      pbtParams({numRuns: 150, seedOffset: 202}),
    );
  });

  test('ego-tool blocks cloud metadata obfuscations even when allowPrivateUrls is true', async () => {
    const word = fc.integer({min: 0, max: 0xffff});
    const metadataHostArb = fc.oneof(
      metadataIpv4Arb.map(o => formatIpv4(o)),
      metadataIpv4Arb.map(o => `[::ffff:${formatIpv4(o)}]`),
      metadataIpv4Arb.map(o => {
        const [hi, lo] = hexWords(o);
        return `[::ffff:${hi}:${lo}]`;
      }),
      metadataIpv4Arb.map(o => `[::ffff:0:${formatIpv4(o)}]`),
      metadataIpv4Arb.map(o => `[64:ff9b::${formatIpv4(o)}]`),
      metadataIpv4Arb.map(o => {
        const [hi, lo] = hexWords(o);
        return `[2002:${hi}:${lo}::1]`;
      }),
      fc.tuple(metadataIpv4Arb, word, word, word, word).map(([o, w2, w3, w4, w5]) => {
        const hi = (~(((o[0] << 8) | o[1])) & 0xffff).toString(16);
        const lo = (~(((o[2] << 8) | o[3])) & 0xffff).toString(16);
        return `[2001:0:${w2.toString(16)}:${w3.toString(16)}:${w4.toString(16)}:${w5.toString(16)}:${hi}:${lo}]`;
      }),
      fc.constantFrom(
        '[fd00:ec2::254]',
        '[FD00:0EC2:0:0:0:0:0:254]',
        'metadata',
        'METADATA.',
        'metadata.google.internal',
        'METADATA.GOOG.',
        'instance-data',
        'INSTANCE-DATA.',
      ),
    );

    fc.assert(
      fc.property(
        fc.constantFrom('http', 'https'),
        metadataHostArb,
        fc.constantFrom('', '/latest/meta-data/'),
        (scheme, host, pathSuffix) => {
          assert.throws(() => validateEgoUrl(`${scheme}://${host}${pathSuffix}`, {allowPrivateUrls: true}));
        },
      ),
      pbtParams({numRuns: 150, seedOffset: 203}),
    );

    // DNS resolution to metadata IPs must also be rejected under allowPrivateUrls: true.
    const resolvedMetadataIpArb = fc.oneof(
      metadataIpv4Arb.map(o => ({address: formatIpv4(o), family: 4})),
      metadataIpv4Arb.map(o => {
        const [hi, lo] = hexWords(o);
        return {address: `::ffff:${hi}:${lo}`, family: 6};
      }),
      fc.constant({address: 'fd00:ec2::254', family: 6}),
    );

    await fc.assert(
      fc.asyncProperty(resolvedMetadataIpArb, async record => {
        await assert.rejects(
          validateEgoUrlWithDns('https://public.example/test', {
            allowPrivateUrls: true,
            lookup: async () => [record],
          }),
          /metadata/i,
        );
      }),
      pbtParams({numRuns: 60, seedOffset: 204}),
    );
  });

  test('web_fetch and ego_browser URL validators both reject disallowed schemes, credentials, local hosts, and blocked IPs', () => {
    const badSchemeUrlArb = fc
      .constantFrom('file:///etc/passwd', 'ftp://example.com/a', 'javascript:alert(1)', 'data:text/html,hi', 'gopher://127.0.0.1/')
      .map(u => u);

    const credUrlArb = fc
      .tuple(
        fc.constantFrom('http', 'https'),
        fc.stringMatching(/^[a-z]{1,8}$/),
        fc.option(fc.stringMatching(/^[a-z0-9]{1,8}$/), {nil: undefined}),
      )
      .map(([scheme, user, pass]) => `${scheme}://${pass ? `${user}:${pass}` : user}@example.com/path`);

    const localHostUrlArb = fc
      .tuple(
        fc.constantFrom('http', 'https'),
        fc.oneof(
          fc.constantFrom(
            'localhost',
            'LOCALHOST',
            'localhost.',
            'localhost.localdomain',
            'ip6-localhost',
            'ip6-loopback',
            'metadata',
            'metadata.goog',
            'metadata.google.internal',
            'instance-data',
            'sub.localhost',
            'sub.localhost.localdomain',
            'printer.local',
            'svc.internal',
            'router.home.arpa',
          ),
          fc.stringMatching(/^[a-z0-9]{1,10}$/).map(label => `${label}.localhost`),
          fc.stringMatching(/^[a-z0-9]{1,10}$/).map(label => `${label}.localhost.localdomain`),
          fc.stringMatching(/^[a-z0-9]{1,10}$/).map(label => `${label}.internal.`),
          fc.stringMatching(/^[a-z0-9]{1,10}$/).map(label => `${label}.home.arpa`),
        ),
      )
      .map(([scheme, host]) => `${scheme}://${host}/test`);

    const blockedIpUrlArb = fc.oneof(
      fc
        .tuple(fc.constantFrom('http', 'https'), blockedIpv4Arb)
        .map(([scheme, octets]) => `${scheme}://${formatIpv4(octets)}/`),
      fc.constantFrom(
        'http://[::1]/',
        'http://[::]/',
        'http://[::ffff:127.0.0.1]/',
        'http://[::ffff:169.254.169.254]/',
        'http://[64:ff9b::127.0.0.1]/',
        'http://[2002:7f00:1::1]/',
        'http://[fe80::1]/',
        'http://0x7f000001/',
        'http://2130706433/',
        'http://0177.0.0.1/',
        'http://127.1/',
        'http://0xa9fea9fe/',
      ),
    );

    const allForbiddenArb = fc.oneof(badSchemeUrlArb, credUrlArb, localHostUrlArb, blockedIpUrlArb);

    fc.assert(
      fc.property(allForbiddenArb, url => {
        assert.throws(() => validateFetchUrlSyntax(url), `web_fetch should reject ${url}`);
        assert.throws(() => validateEgoUrl(url, {allowPrivateUrls: false}), `ego_browser should reject ${url}`);
      }),
      pbtParams({numRuns: 200, seedOffset: 205}),
    );

    // Public IPv4 URLs are accepted by both validators, and validateEgoUrl is idempotent.
    const publicUrlArb = fc
      .tuple(
        fc.constantFrom('http', 'https'),
        publicIpv4Arb,
        fc.constantFrom('', '/docs', '/a/b?x=1'),
      )
      .map(([scheme, octets, suffix]) => `${scheme}://${formatIpv4(octets)}${suffix}`);

    fc.assert(
      fc.property(publicUrlArb, url => {
        const fetched = validateFetchUrlSyntax(url);
        const ego = validateEgoUrl(url, {allowPrivateUrls: false});
        assert.equal(fetched.url.toString(), ego);
        assert.equal(validateEgoUrl(ego, {allowPrivateUrls: false}), ego);
      }),
      pbtParams({numRuns: 120, seedOffset: 206}),
    );
  });

  test('validateEgoInput always rejects disallowed shell/code execution keys regardless of action', () => {
    const disallowedKeyArb = fc.constantFrom('command', 'cmd', 'script', 'code', 'eval', 'args', 'argv', 'flags', 'shell');
    const actionArb = fc.constantFrom('open', 'snapshot', 'read_text', 'click', 'fill', 'press', 'scroll', 'tabs', 'hand_off', 'close');

    fc.assert(
      fc.property(actionArb, disallowedKeyArb, fc.string({maxLength: 30}), (action, badKey, badVal) => {
        const payload: Record<string, unknown> = {action, spaceId: 1, [badKey]: badVal};
        assert.throws(() => validateEgoInput(payload), /Disallowed argument/);
      }),
      pbtParams({numRuns: 100, seedOffset: 207}),
    );
  });

  test('buildEgoScript enforces shared host/suffix blocklists in CDP subresource patterns and runtime redirect checks', async () => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (
      taskSpace: unknown,
      listTaskSpaces: unknown,
      claimTaskSpace: unknown,
      takeOverTaskSpace: unknown,
      consoleObj: {log: (line: string) => void},
    ) => Promise<void>;

    const runOpenWithRedirect = async (redirectTarget: string, allowPrivateUrls: boolean) => {
      const marker = '__PARITY_MARKER__:';
      const input = validateEgoInput({action: 'open', url: 'https://93.184.216.34/'}, {allowPrivateUrls});
      const script = buildEgoScript(input, marker);
      const runner = new AsyncFunction('taskSpace', 'listTaskSpaces', 'claimTaskSpace', 'takeOverTaskSpace', 'console', script);

      let capturedPatterns: string[] = [];
      let currentUrl = 'about:blank';
      let evacuated = false;
      const fakePage = {
        label: 'p1',
        cdp: async (method: string, params?: Record<string, unknown>) => {
          if (method === 'Network.setBlockedURLs' && Array.isArray(params?.urlPatterns)) {
            capturedPatterns = (params.urlPatterns as Array<{urlPattern: string}>).map(p => p.urlPattern);
          }
        },
        goto: async (target: string) => {
          if (target === 'about:blank') {
            evacuated = true;
            currentUrl = 'about:blank';
          } else {
            currentUrl = redirectTarget;
          }
        },
        url: async () => currentUrl,
        title: async () => 'Should Not Read',
        snapshot: async () => 'Should Not Read',
      };
      const fakeTask = {spaceId: 1, pages: async () => [], tabs: async () => [], newPage: async () => fakePage};
      const logs: string[] = [];
      await runner(async () => fakeTask, async () => [], async () => fakeTask, async () => fakeTask, {
        log: line => logs.push(String(line)),
      });
      const line = logs.find(entry => entry.startsWith(marker));
      assert.ok(line, 'Expected emitted marker payload');
      const payload = JSON.parse(line.slice(marker.length)) as {ok: boolean; error?: string};
      return {capturedPatterns, evacuated, payload};
    };

    // 1. Default mode: every shared hostname & suffix is blocked in CDP subresource patterns and evacuated on redirect.
    const defaultTargets = [
      ...[...BLOCKED_HOSTNAMES].map(host => `http://${host}/admin`),
      ...BLOCKED_HOST_SUFFIXES.map(suffix => `http://sub${suffix}/admin`),
    ];
    let checkedDefaultPatterns = false;
    for (const target of defaultTargets) {
      const defaultRun = await runOpenWithRedirect(target, false);
      assert.equal(defaultRun.evacuated, true, `Expected evacuation for ${target}`);
      assert.equal(defaultRun.payload.ok, false, `Expected rejection for ${target}`);
      assert.match(defaultRun.payload.error ?? '', /Blocked browser navigation\/redirect/);
      if (!checkedDefaultPatterns) {
        checkedDefaultPatterns = true;
        for (const host of BLOCKED_HOSTNAMES) {
          assert.ok(defaultRun.capturedPatterns.includes(`http://${host}/*`), `Missing http pattern for ${host}`);
          assert.ok(defaultRun.capturedPatterns.includes(`https://${host}/*`), `Missing https pattern for ${host}`);
          assert.ok(defaultRun.capturedPatterns.includes(`http://${host}:*/*`), `Missing http:port pattern for ${host}`);
        }
        for (const suffix of BLOCKED_HOST_SUFFIXES) {
          assert.ok(defaultRun.capturedPatterns.includes(`http://*${suffix}/*`), `Missing http suffix pattern for ${suffix}`);
          assert.ok(defaultRun.capturedPatterns.includes(`https://*${suffix}/*`), `Missing https suffix pattern for ${suffix}`);
          assert.ok(defaultRun.capturedPatterns.includes(`http://*${suffix}:*/*`), `Missing http:port suffix pattern for ${suffix}`);
        }
      }
    }

    // 2. allowPrivateUrls: true still blocks every shared cloud metadata hostname in CDP patterns and runtime redirects.
    for (const metadataHost of CLOUD_METADATA_HOSTNAMES) {
      const metaRun = await runOpenWithRedirect(`http://${metadataHost}/latest/meta-data/`, true);
      assert.equal(metaRun.evacuated, true, `Expected evacuation for metadata host ${metadataHost}`);
      assert.equal(metaRun.payload.ok, false);
      assert.match(metaRun.payload.error ?? '', /Blocked cloud metadata host in browser/);
      assert.ok(metaRun.capturedPatterns.includes(`http://${metadataHost}/*`), `Missing metadata CDP pattern for ${metadataHost}`);
      assert.ok(metaRun.capturedPatterns.includes(`http://${metadataHost}:*/*`), `Missing metadata port CDP pattern for ${metadataHost}`);
    }
  });
});
