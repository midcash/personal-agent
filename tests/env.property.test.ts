import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';
import fc from 'fast-check';
import {ALLOWED_ENV_KEYS, loadEnv, parseHostOptions} from '../durable_mvp/env.ts';
import {pbtParams} from './pbt-config.ts';

const ALLOWED_LIST = [...ALLOWED_ENV_KEYS];

// Non-empty single-line value with no leading/trailing whitespace or outer matching quotes.
const safeLiteralValueArb = fc
  .stringMatching(/^[A-Za-z0-9_./:@$%^*+=;,-]{1,32}$/)
  .filter(v => !(v.length >= 2 && v[0] === v[v.length - 1] && (v[0] === "'" || v[0] === '"')));

const forbiddenKeyArb = fc
  .oneof(
    fc.constantFrom('PATH', 'NODE_OPTIONS', 'OPENAI_API_KEY', 'HTTP_PROXY', 'SHELL', 'DEEPSEEK_EXTRA'),
    fc.stringMatching(/^[A-Z][A-Z0-9_]{1,18}$/),
  )
  .filter(k => !ALLOWED_ENV_KEYS.has(k));

describe('env loader and CLI option property tests', () => {
  test('loadEnv enforces key allowlist, never overwrites existing env, and preserves literal values without shell expansion', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-pbt-'));
    try {
      const entryArb = fc.record({
        key: fc.oneof(fc.constantFrom(...ALLOWED_LIST), forbiddenKeyArb),
        value: fc.oneof(
          safeLiteralValueArb,
          fc.constantFrom('$(whoami)', '`id`', '$HOME/secret', '%PATH%', 'sk-abc$123;echo'),
        ),
        quote: fc.constantFrom<'none' | 'single' | 'double'>('none', 'single', 'double'),
      });

      const preExistingArb = fc.dictionary(fc.constantFrom(...ALLOWED_LIST), safeLiteralValueArb);

      fc.assert(
        fc.property(
          fc.array(entryArb, {minLength: 1, maxLength: 12}),
          preExistingArb,
          fc.boolean(),
          fc.constantFrom('\n', '\r\n'),
          (entries, preExisting, withBom, eol) => {
            const envFile = path.join(tempDir, '.env');
            const lines = entries.map(({key, value, quote}) => {
              const formatted = quote === 'single' ? `'${value}'` : quote === 'double' ? `"${value}"` : value;
              return `${key}=${formatted}`;
            });
            fs.writeFileSync(envFile, `${withBom ? '\uFEFF' : ''}${lines.join(eol)}${eol}`, 'utf8');

            const target: Record<string, string | undefined> = {...preExisting};
            loadEnv(envFile, target);

            // 1. No non-allowlisted keys may ever appear in target.
            for (const key of Object.keys(target)) {
              assert.ok(ALLOWED_ENV_KEYS.has(key), `Unexpected non-allowlisted key loaded: ${key}`);
            }

            // 2. Pre-existing keys are never overwritten.
            for (const [key, originalValue] of Object.entries(preExisting)) {
              assert.equal(target[key], originalValue);
            }

            // 3. First valid non-empty entry for an unset allowlisted key wins literally (no shell expansion).
            for (const allowedKey of ALLOWED_LIST) {
              if (preExisting[allowedKey] !== undefined) continue;
              const firstMatch = entries.find(e => e.key === allowedKey && e.value.length > 0);
              assert.equal(target[allowedKey], firstMatch?.value);
            }
          },
        ),
        pbtParams({numRuns: 60, seedOffset: 300}),
      );
    } finally {
      fs.rmSync(tempDir, {recursive: true, force: true});
    }
  });

  test('parseHostOptions accepts all valid ports/modes and rejects invalid ports, modes, and blank data dirs', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<'offline' | 'deepseek'>('offline', 'deepseek'),
        fc.integer({min: 0, max: 65_535}),
        fc.option(fc.stringMatching(/^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,23}$/), {nil: undefined}),
        (mode, port, data) => {
          const argv = ['--mode', mode, '--port', String(port)];
          if (data !== undefined) argv.push('--data', data);
          const opts = parseHostOptions(argv);
          assert.deepEqual(opts, {mode, port, data, nowFile: undefined});
        },
      ),
      pbtParams({numRuns: 120, seedOffset: 301}),
    );

    const invalidPortArb = fc.oneof(
      fc.integer({min: 65_536, max: 1_000_000}).map(String),
      fc.integer({min: -1000, max: -1}).map(String),
      fc.constantFrom('', 'abc', '80.5', '8765 ', ' 8765', '0x10', 'NaN'),
    );
    fc.assert(
      fc.property(invalidPortArb, badPort => {
        assert.throws(() => parseHostOptions(['--port', badPort]), /Invalid port/);
      }),
      pbtParams({numRuns: 100, seedOffset: 302}),
    );

    const invalidModeArb = fc.string({minLength: 1, maxLength: 16}).filter(m => m !== 'offline' && m !== 'deepseek' && !m.startsWith('-'));
    fc.assert(
      fc.property(invalidModeArb, badMode => {
        assert.throws(() => parseHostOptions(['--mode', badMode]), /mode must be offline or deepseek/);
      }),
      pbtParams({numRuns: 80, seedOffset: 303}),
    );

    const blankDataArb = fc.constantFrom('', ' ', '   ', '\t');
    fc.assert(
      fc.property(blankDataArb, blank => {
        assert.throws(() => parseHostOptions(['--data', blank]), /Invalid data directory/);
      }),
      pbtParams({numRuns: 20, seedOffset: 304}),
    );
  });
});
