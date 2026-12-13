import assert from 'node:assert/strict';
import {describe, test} from 'vitest';
import fc from 'fast-check';
import {
  isBlockedIp,
  isBlockedIpv4Octets,
  validateFetchUrlSyntax,
} from '../src/adapters/web-tools.ts';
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
        assert.equal(isBlockedIp(`::${v4}`), true);
      }),
      pbtParams({numRuns: 200, seedOffset: 200}),
    );
  });

  test('isBlockedIp blocks all reserved IPv6 prefixes and fails closed on scoped/malformed inputs', () => {
    const word = fc.integer({min: 0, max: 0xffff}).map(n => n.toString(16));
    const reservedIpv6Arb = fc.oneof(
      fc.tuple(fc.integer({min: 0xfc00, max: 0xfdff}).map(n => n.toString(16)), word).map(([a, b]) => `${a}::${b}`),
      fc.tuple(fc.integer({min: 0xfe80, max: 0xfebf}).map(n => n.toString(16)), word).map(([a, b]) => `${a}::${b}`),
      fc.tuple(fc.integer({min: 0xfec0, max: 0xfeff}).map(n => n.toString(16)), word).map(([a, b]) => `${a}::${b}`),
      fc.tuple(fc.integer({min: 0xff00, max: 0xffff}).map(n => n.toString(16)), word).map(([a, b]) => `${a}::${b}`),
      word.map(w => `2001:db8::${w}`),
      fc.tuple(word, word).map(([a, b]) => `2001:0:${a}:${b}::1`),
      word.map(w => `100::${w}`),
      word.map(w => `64:ff9b:1::${w}`),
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

  test('web_fetch URL validator rejects disallowed schemes, credentials, local hosts, and blocked IPs while allowing public IPv4', () => {
    const badSchemeUrlArb = fc.constantFrom(
      'file:///etc/passwd',
      'ftp://example.com/a',
      'javascript:alert(1)',
      'data:text/html,hi',
      'gopher://127.0.0.1/',
    );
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
            'printer.local',
            'svc.internal',
            'router.home.arpa',
          ),
          fc.stringMatching(/^[a-z0-9]{1,10}$/).map(label => `${label}.localhost`),
          fc.stringMatching(/^[a-z0-9]{1,10}$/).map(label => `${label}.internal.`),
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
      }),
      pbtParams({numRuns: 200, seedOffset: 205}),
    );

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
        assert.ok(fetched.url.toString().startsWith('http'));
      }),
      pbtParams({numRuns: 120, seedOffset: 206}),
    );
  });
});
