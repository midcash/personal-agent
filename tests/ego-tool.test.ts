import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {defineExtension, type ToolExecutionApi} from '@earendil-works/pi-durable';
import {BACKGROUND_CONTEXT} from '@earendil-works/chord/context';
import {calendarTools} from '../durable_mvp/calendar.ts';
import {
  buildEgoScript,
  EGO_ALLOWED_ACTIONS,
  egoTools,
  runEgoProcess,
  validateEgoInput,
  validateEgoUrl,
  validateEgoUrlWithDns,
  WEB_AND_EGO_PROMPT_GUIDANCE,
  type EgoLookupFn,
  type EgoProcessRequest,
  type EgoProcessResult,
  type EgoProcessRunner,
} from '../durable_mvp/ego-tool.ts';

const PUBLIC_LOOKUP: EgoLookupFn = async () => [{address: '93.184.216.34', family: 4}];

const DUMMY_API = {
  conversationId: 'conv-test',
  taskId: 'task-test',
  callId: 'call-test',
} as unknown as ToolExecutionApi;

function extractMarker(script: string): string {
  const match = /const MARKER = ("__EGO_TOOL_RESULT_[0-9a-f]+__:");/.exec(script);
  assert.ok(match, 'generated script must contain per-invocation random marker');
  return JSON.parse(match[1]) as string;
}

function extractInput(script: string): Record<string, unknown> {
  const match = /^const INPUT = (\{.*\});$/m.exec(script);
  assert.ok(match, 'generated script must embed validated INPUT as JSON');
  return JSON.parse(match[1]) as Record<string, unknown>;
}

function createScriptedRunner(
  handler: (req: EgoProcessRequest, marker: string, input: Record<string, unknown>) => EgoProcessResult | Promise<EgoProcessResult>,
): {runner: EgoProcessRunner; requests: EgoProcessRequest[]} {
  const requests: EgoProcessRequest[] = [];
  const runner: EgoProcessRunner = async req => {
    requests.push(req);
    const marker = extractMarker(req.stdin);
    const input = extractInput(req.stdin);
    return await handler(req, marker, input);
  };
  return {runner, requests};
}

describe('egoTools metadata and composition', () => {
  test('exports unsafe-replay sequential ego_browser tool and composes with calendarTools', () => {
    const events: string[] = [];
    const tools = egoTools(kind => events.push(kind));
    assert.equal(tools.length, 1);
    const [tool] = tools;
    assert.equal(tool.name, 'ego_browser');
    assert.equal(tool.replay, 'unsafe');
    assert.equal(tool.executionMode, 'sequential');
    assert.ok(tool.outputLimits?.maxBytes && tool.outputLimits.maxBytes <= 64 * 1024);

    // Verify clean extension composition alongside existing tools.
    const ext = defineExtension({
      name: 'composition-check',
      tools: [...calendarTools(kind => events.push(kind)), ...tools],
    });
    assert.equal(ext.tools?.length, 6);

    // Escalation order & safety rules in prompt guidance
    assert.ok(WEB_AND_EGO_PROMPT_GUIDANCE.includes('web_search'));
    assert.ok(WEB_AND_EGO_PROMPT_GUIDANCE.includes('web_fetch'));
    assert.ok(WEB_AND_EGO_PROMPT_GUIDANCE.includes('ego_browser'));
    assert.ok(WEB_AND_EGO_PROMPT_GUIDANCE.includes('hand_off'));
    assert.ok(WEB_AND_EGO_PROMPT_GUIDANCE.includes('close'));
    assert.match(WEB_AND_EGO_PROMPT_GUIDANCE, /登录|验证码|人机验证|CAPTCHA/i);
    assert.match(WEB_AND_EGO_PROMPT_GUIDANCE, /禁止.*绕过|不得.*绕过/);
    assert.match(WEB_AND_EGO_PROMPT_GUIDANCE, /严禁编造|不得编造/);
  });

  test('rejects invalid serverName or executable configuration at creation time', () => {
    assert.throws(() => egoTools(() => {}, {serverName: 'bad;name'}), /Invalid ego-browser serverName/);
    assert.throws(() => egoTools(() => {}, {serverName: 'has space'}), /Invalid ego-browser serverName/);
    assert.throws(() => egoTools(() => {}, {serverName: ''}), /Invalid ego-browser serverName/);
    assert.throws(() => egoTools(() => {}, {executable: '   '}), /Invalid ego-browser executable/);
    assert.throws(() => egoTools(() => {}, {executable: 'ego\nwhoami'}), /Invalid ego-browser executable/);
  });
});

describe('ego_browser URL and input allowlist validation', () => {
  test('accepts public http/https URLs and rejects dangerous schemes, credentials, and private/metadata hosts', () => {
    assert.equal(validateEgoUrl('https://example.com/path?a=1#frag'), 'https://example.com/path?a=1#frag');
    assert.equal(validateEgoUrl('http://docs.example.org/guide'), 'http://docs.example.org/guide');

    const rejectedUrls = [
      '',
      '   ',
      'not-a-url',
      'file:///C:/Windows/win.ini',
      'file://localhost/etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'chrome://settings',
      'edge://flags',
      'about:blank',
      'ftp://example.com/file.txt',
      'https://user:pass@example.com/',
      'https://example.com/\r\nInjected: 1',
      'http://localhost:8765/',
      'http://sub.localhost/test',
      'http://127.0.0.1:8765/',
      'http://0x7f000001/',
      'http://[::1]:8765/',
      'http://[::ffff:127.0.0.1]/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:100.100.100.200]/latest/meta-data/',
      'http://metadata.google.internal/',
      'http://[fe80::1]/',
      'http://[fe81::1]/',
      'http://[fe8f::1]/',
      'http://[febf::1]/',
      'http://[64:ff9b::127.0.0.1]/',
      'http://[64:ff9b::169.254.169.254]/',
      'http://[2002:7f00:1::1]/',
      'http://[::127.0.0.1]/',
      'http://[::169.254.169.254]/',
      'http://[::ffff:0:127.0.0.1]/',
    ];
    for (const bad of rejectedUrls) {
      assert.throws(() => validateEgoUrl(bad), `expected rejection for URL: ${bad}`);
    }

    // Explicit opt-in allows loopback/private hosts while STILL blocking cloud metadata (including IPv6-embedded forms).
    assert.equal(
      validateEgoUrl('http://127.0.0.1:8765/', {allowPrivateUrls: true}),
      'http://127.0.0.1:8765/',
    );
    const alwaysBlockedMetadataUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/',
      'http://[::ffff:100.100.100.200]/',
      'http://[::ffff:0:169.254.169.254]/',
      'http://[::ffff:0:100.100.100.200]/',
      'http://[64:ff9b::169.254.169.254]/',
      'http://[64:ff9b::100.100.100.200]/',
      'http://[::169.254.169.254]/',
      'http://[::100.100.100.200]/',
      'http://[2002:a9fe:a9fe::1]/',
      'http://[2002:6464:64c8::1]/',
      'http://[fd00:ec2::254]/',
      'http://[2001:0::5601:5601]/', // Teredo-obfuscated 169.254.169.254
    ];
    for (const metaUrl of alwaysBlockedMetadataUrls) {
      assert.throws(
        () => validateEgoUrl(metaUrl, {allowPrivateUrls: true}),
        /cloud metadata/,
        `expected cloud metadata block even with allowPrivateUrls for ${metaUrl}`,
      );
    }
  });

  test('validates all allowlisted actions and rejects unknown actions, raw shell keys, and metacharacters', () => {
    assert.equal(EGO_ALLOWED_ACTIONS.length, 10);

    assert.equal(validateEgoInput({action: 'open', url: 'https://example.com'}).action, 'open');
    assert.equal(validateEgoInput({action: 'snapshot', spaceId: 3, scope: 'full_page'}).scope, 'full_page');
    assert.equal(validateEgoInput({action: 'snapshot', spaceId: 3, scope: 'subtree', root: '@12'}).root, '@12');
    assert.equal(validateEgoInput({action: 'snapshot', spaceId: 3, scope: 'subtree', root: 'ref=12'}).root, 'ref=12');
    assert.equal(validateEgoInput({action: 'read_text', spaceId: 3, selector: 'main article'}).selector, 'main article');
    assert.equal(validateEgoInput({action: 'click', spaceId: 3, selector: '@21', label: 'click sign in'}).label, 'click sign in');
    assert.equal(validateEgoInput({action: 'fill', spaceId: 3, selector: '#q', text: '北京天气', submit: true}).submit, true);
    assert.equal(validateEgoInput({action: 'press', spaceId: 3, key: 'ControlOrMeta+a'}).key, 'ControlOrMeta+a');
    assert.equal(validateEgoInput({action: 'scroll', spaceId: 3, direction: 'down', amount: 800}).amount, 800);
    assert.equal(validateEgoInput({action: 'tabs'}).spaceId, undefined);
    assert.equal(validateEgoInput({action: 'hand_off', spaceId: 3}).action, 'hand_off');
    assert.deepEqual(validateEgoInput({action: 'close', spaceId: 3, keep: ['p1']}).keep, ['p1']);

    // Unknown actions & shell-injection attempts
    for (const badAction of ['eval', 'bash', 'powershell', 'nodejs', 'open; calc.exe', '--eval', '', 42]) {
      assert.throws(() => validateEgoInput({action: badAction}), /Unsupported ego_browser action/);
    }

    // Disallowed raw execution keys
    for (const key of ['command', 'cmd', 'script', 'code', 'eval', 'args', 'argv', 'flags', 'shell']) {
      assert.throws(() => validateEgoInput({action: 'tabs', [key]: 'whoami'}), /Disallowed argument/);
    }

    // Invalid page labels, keys, subtree roots, missing spaceId, out-of-range bounds
    assert.throws(() => validateEgoInput({action: 'snapshot', spaceId: 1, page: 'p1; whoami'}), /page must match/);
    assert.throws(() => validateEgoInput({action: 'snapshot', spaceId: 1, page: 'p0'}), /page must match/);
    assert.throws(() => validateEgoInput({action: 'close', spaceId: 1, keep: ['p1', 'p2 && calc']}), /keep\[1\] must match/);
    assert.throws(() => validateEgoInput({action: 'press', spaceId: 1, key: 'Enter; calc.exe'}), /valid key name/);
    assert.throws(() => validateEgoInput({action: 'snapshot', spaceId: 1, scope: 'subtree'}), /requires a snapshot ref/);
    assert.throws(() => validateEgoInput({action: 'snapshot', spaceId: 1, scope: 'subtree', root: '@1;whoami'}), /requires a snapshot ref/);
    assert.throws(() => validateEgoInput({action: 'snapshot', spaceId: 1, scope: 'viewport', root: '@12'}), /only valid when scope is "subtree"/);
    assert.throws(() => validateEgoInput({action: 'click', selector: '@1'}), /requires spaceId/);
    assert.throws(() => validateEgoInput({action: 'open', url: 'https://example.com', timeoutMs: 500}), /timeoutMs must be/);
    assert.throws(() => validateEgoInput({action: 'open', url: 'https://example.com', maxChars: 50}), /maxChars must be/);
    assert.throws(() => validateEgoInput({action: 'scroll', spaceId: 1, amount: 99999}), /amount must be/);
  });
});

describe('ego_browser execution via injected CLI runner boundary', () => {
  test('executes allowlisted actions safely without shell interpolation and parses Windows stderr output', async () => {
    const events: string[] = [];
    const {runner, requests} = createScriptedRunner((_req, marker, input) => {
      // Simulate real Windows ego-browser 0.6.x writing console output + notice to stderr.
      return {
        exitCode: 0,
        stdout: '',
        stderr:
          `${marker}${JSON.stringify({
            ok: true,
            spaceId: 7,
            page: 'p1',
            url: input.url,
            title: 'Example Domain',
            content: '- heading "Example Domain"\n- link "More info" @1',
            totalChars: 48,
            offset: 0,
          })}\r\n` +
          '[ego-browser:notice] Ego Lite update is available (current 0.6.4.23).\r\n',
      };
    });

    const [tool] = egoTools(kind => events.push(kind), {
      runner,
      lookup: PUBLIC_LOOKUP,
      serverName: 'work-profile.1',
    });

    const res = await tool.execute(
      {action: 'open', url: 'https://example.com', goal: 'inspect example'},
      DUMMY_API,
      BACKGROUND_CONTEXT,
    );

    assert.deepEqual(events, ['tool']);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].executable, 'ego-browser');
    assert.deepEqual(requests[0].args, ['--ego-server-name=work-profile.1', 'nodejs']);
    const text = res.output?.[0]?.type === 'text' ? res.output[0].text : '';
    assert.ok(text.includes('action: open'));
    assert.ok(text.includes('spaceId: 7'));
    assert.ok(text.includes('page: p1'));
    assert.ok(text.includes('Example Domain'));
    assert.ok(!text.includes('[ego-browser:notice]'));
    assert.deepEqual(res.details, {
      action: 'open',
      spaceId: 7,
      page: 'p1',
      url: 'https://example.com/',
      title: 'Example Domain',
      truncated: false,
    });
  });

  test('safely JSON-embeds adversarial selector/text payloads and ignores spoofed markers', async () => {
    const hostileSelector = '"; process.exit(99); // ${process.env.SECRET}';
    const hostileText = 'hello `world` $(whoami) \u2028\u2029 __EGO_TOOL_RESULT_fake__:{"ok":true}';
    const {runner, requests} = createScriptedRunner((_req, marker, input) => {
      assert.equal(input.selector, hostileSelector);
      assert.equal(input.text, hostileText);
      return {
        exitCode: 0,
        stdout: '__EGO_TOOL_RESULT_0000000000000000__:{"ok":true,"content":"SPOOFED"}\n',
        stderr: `${marker}${JSON.stringify({
          ok: true,
          spaceId: 9,
          page: 'p1',
          url: 'https://example.com/form',
          title: 'Form',
          content: 'REAL CONTENT',
          totalChars: 12,
          offset: 0,
        })}\n`,
      };
    });

    const [tool] = egoTools(() => {}, {runner});
    const res = await tool.execute(
      {action: 'fill', spaceId: 9, selector: hostileSelector, text: hostileText},
      DUMMY_API,
      BACKGROUND_CONTEXT,
    );

    const text = res.output?.[0]?.type === 'text' ? res.output[0].text : '';
    assert.ok(text.includes('REAL CONTENT'));
    assert.ok(!text.includes('SPOOFED'));
    // Ensure U+2028/U+2029 are escaped in the generated script literal.
    assert.ok(!requests[0].stdin.includes('\u2028'));
    assert.ok(!requests[0].stdin.includes('\u2029'));
  });

  test('truncates oversized output by Unicode code points with pagination hint', async () => {
    const longText = '中🚀'.repeat(300); // 600 code points
    const {runner} = createScriptedRunner((_req, marker) => ({
      exitCode: 0,
      stdout: '',
      stderr: `${marker}${JSON.stringify({
        ok: true,
        spaceId: 2,
        page: 'p1',
        url: 'https://example.com/long',
        title: 'Long',
        content: longText,
        totalChars: 600,
        offset: 0,
      })}\n`,
    }));

    const [tool] = egoTools(() => {}, {runner, maxOutputChars: 300});
    const res = await tool.execute(
      {action: 'read_text', spaceId: 2, maxChars: 250},
      DUMMY_API,
      BACKGROUND_CONTEXT,
    );

    const text = res.output?.[0]?.type === 'text' ? res.output[0].text : '';
    assert.ok(text.includes('[ego_browser output slice: chars 0-250 of 600; pass offset=250 to read more]'));
    assert.equal((res.details as {truncated?: boolean}).truncated, true);
  });

  test('handles missing binary (ENOENT), timeout, abort, runtime script error, and non-zero exit cleanly', async () => {
    const missingTool = egoTools(() => {}, {
      runner: async () => ({
        exitCode: null,
        stdout: '',
        stderr: '',
        spawnErrorCode: 'ENOENT',
        spawnErrorMessage: 'spawn ego-browser ENOENT',
      }),
    })[0];
    await assert.rejects(
      () => missingTool.execute({action: 'tabs'}, DUMMY_API, BACKGROUND_CONTEXT),
      /not found on PATH.*Install Ego Lite/,
    );

    const timedOutTool = egoTools(() => {}, {
      runner: async () => ({exitCode: null, stdout: '', stderr: '', timedOut: true}),
    })[0];
    await assert.rejects(
      () => timedOutTool.execute({action: 'tabs', timeoutMs: 2000}, DUMMY_API, BACKGROUND_CONTEXT),
      /timed out after 2000ms/,
    );

    const abortedTool = egoTools(() => {}, {
      runner: async () => ({exitCode: null, stdout: '', stderr: '', aborted: true}),
    })[0];
    await assert.rejects(
      () => abortedTool.execute({action: 'tabs'}, DUMMY_API, BACKGROUND_CONTEXT),
      /aborted/,
    );

    const {runner: errorRunner} = createScriptedRunner((_req, marker) => ({
      exitCode: 0,
      stdout: '',
      stderr: `${marker}${JSON.stringify({ok: false, code: 'EGO_PAGE_UNRESPONSIVE', error: 'Navigation pending'})}\n`,
    }));
    const scriptErrorTool = egoTools(() => {}, {runner: errorRunner})[0];
    await assert.rejects(
      () => scriptErrorTool.execute({action: 'click', spaceId: 1, selector: '@5'}, DUMMY_API, BACKGROUND_CONTEXT),
      /\[EGO_PAGE_UNRESPONSIVE\] Navigation pending/,
    );

    const crashTool = egoTools(() => {}, {
      runner: async () => ({exitCode: 1, stdout: '', stderr: 'Ego daemon unreachable'}),
    })[0];
    await assert.rejects(
      () => crashTool.execute({action: 'tabs'}, DUMMY_API, BACKGROUND_CONTEXT),
      /exited with code 1 without a valid tool result: Ego daemon unreachable/,
    );
  });

  test('blocks execution immediately in offline mode without spawning any process', async () => {
    let called = false;
    const [tool] = egoTools(() => {}, {
      offline: true,
      runner: async () => {
        called = true;
        return {exitCode: 0, stdout: '', stderr: ''};
      },
    });
    await assert.rejects(
      () => tool.execute({action: 'open', url: 'https://example.com'}, DUMMY_API, BACKGROUND_CONTEXT),
      /Offline mode blocks ego_browser/,
    );
    assert.equal(called, false);
  });

  test('buildEgoScript generates valid JavaScript syntax for every allowlisted action', () => {
    const samples = [
      validateEgoInput({action: 'open', url: 'https://example.com'}),
      validateEgoInput({action: 'snapshot', spaceId: 1}),
      validateEgoInput({action: 'read_text', spaceId: 1}),
      validateEgoInput({action: 'click', spaceId: 1, selector: '@1'}),
      validateEgoInput({action: 'fill', spaceId: 1, selector: '#q', text: 'abc'}),
      validateEgoInput({action: 'press', spaceId: 1, key: 'Enter'}),
      validateEgoInput({action: 'scroll', spaceId: 1, direction: 'up'}),
      validateEgoInput({action: 'tabs'}),
      validateEgoInput({action: 'hand_off', spaceId: 1}),
      validateEgoInput({action: 'close', spaceId: 1}),
    ];
    for (const sample of samples) {
      const script = buildEgoScript(sample, '__TEST_MARKER__:');
      // Verify syntactically valid async module body by compiling with AsyncFunction (never executed).
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (body: string) => unknown;
      assert.doesNotThrow(() => new AsyncFunction(script), `syntax error for action ${sample.action}`);
    }
  });

  test('buildEgoScript installs CDP network guard before goto and evacuates disallowed redirects and popups at runtime', async () => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (
      taskSpace: unknown,
      listTaskSpaces: unknown,
      claimTaskSpace: unknown,
      takeOverTaskSpace: unknown,
      consoleObj: {log: (line: string) => void},
    ) => Promise<void>;

    const parseEmitted = (lines: string[], marker: string) => {
      const matched = lines.find(line => line.startsWith(marker));
      assert.ok(matched, 'expected script to emit marker line');
      return JSON.parse(matched.slice(marker.length)) as {ok: boolean; error?: string};
    };

    // Subcase A: `open` installs CDP network guard before `goto` and evacuates redirect to loopback without reading content
    {
      const marker = '__RUNTIME_OPEN_MARKER__:';
      const input = validateEgoInput({action: 'open', url: 'https://93.184.216.34/'});
      const script = buildEgoScript(input, marker);
      const runner = new AsyncFunction('taskSpace', 'listTaskSpaces', 'claimTaskSpace', 'takeOverTaskSpace', 'console', script);

      const calls: string[] = [];
      let currentUrl = 'about:blank';
      let titleCalled = false;
      let snapshotCalled = false;
      const fakePage = {
        label: 'p1',
        cdp: async (method: string, params?: Record<string, unknown>) => {
          calls.push(`cdp:${method}`);
          if (method === 'Network.setBlockedURLs') {
            const patterns = Array.isArray(params?.urlPatterns)
              ? (params.urlPatterns as Array<{urlPattern: string}>).map(p => p.urlPattern)
              : [];
            assert.ok(patterns.includes('http://169.254.169.254/*'));
            assert.ok(patterns.includes('http://127.*'));
          }
        },
        goto: async (targetUrl: string) => {
          calls.push(`goto:${targetUrl}`);
          currentUrl = targetUrl === 'https://93.184.216.34/' ? 'http://127.0.0.1/secret' : targetUrl;
        },
        url: async () => currentUrl,
        title: async () => {
          titleCalled = true;
          return 'Secret Title';
        },
        snapshot: async () => {
          snapshotCalled = true;
          return 'Secret Snapshot';
        },
      };
      const fakeTask = {
        spaceId: 7,
        pages: async () => [],
        tabs: async () => [],
        newPage: async () => fakePage,
      };
      const logs: string[] = [];

      await runner(
        async () => fakeTask,
        async () => [],
        async () => fakeTask,
        async () => fakeTask,
        {log: line => logs.push(String(line))},
      );

      const enableIdx = calls.indexOf('cdp:Network.enable');
      const blockIdx = calls.indexOf('cdp:Network.setBlockedURLs');
      const gotoIdx = calls.indexOf('goto:https://93.184.216.34/');
      const evacuateIdx = calls.indexOf('goto:about:blank');
      assert.ok(
        enableIdx >= 0 && blockIdx > enableIdx && gotoIdx > blockIdx,
        `unexpected call order: ${calls.join(', ')} | logs: ${logs.join('; ')}`,
      );
      assert.ok(evacuateIdx > gotoIdx, `expected evacuation to about:blank after redirect: ${calls.join(', ')}`);
      assert.equal(titleCalled, false);
      assert.equal(snapshotCalled, false);

      const payload = parseEmitted(logs, marker);
      assert.equal(payload.ok, false);
      assert.match(payload.error ?? '', /Blocked browser navigation\/redirect.*127\.0\.0\.1/);
    }

    // Subcase B: `click` closes popup navigated to cloud metadata before taking post-click title/snapshot
    {
      const marker = '__RUNTIME_CLICK_MARKER__:';
      const input = validateEgoInput({action: 'click', spaceId: 1, selector: '@1'});
      const script = buildEgoScript(input, marker);
      const runner = new AsyncFunction('taskSpace', 'listTaskSpaces', 'claimTaskSpace', 'takeOverTaskSpace', 'console', script);

      let popupClosed = false;
      let titleCalled = false;
      let snapshotCalled = false;
      const fakeMainPage = {
        label: 'p1',
        url: async () => 'https://93.184.216.34/',
        click: async () => ({popups: [{label: 'p2'}]}),
        title: async () => {
          titleCalled = true;
          return 'Main';
        },
        snapshot: async () => {
          snapshotCalled = true;
          return 'Main Snapshot';
        },
      };
      const fakePopupPage = {
        label: 'p2',
        url: async () => 'http://169.254.169.254/latest/meta-data/',
        close: async () => {
          popupClosed = true;
        },
      };
      const fakeTask = {
        spaceId: 1,
        pages: async () => [fakeMainPage],
        page: (label: string) => {
          assert.equal(label, 'p2');
          return fakePopupPage;
        },
      };
      const logs: string[] = [];

      await runner(
        async (id: number) => {
          assert.equal(id, 1);
          return fakeTask;
        },
        async () => [{id: 1, ownership: 'agent'}],
        async () => fakeTask,
        async () => fakeTask,
        {log: line => logs.push(String(line))},
      );

      assert.equal(popupClosed, true);
      assert.equal(titleCalled, false);
      assert.equal(snapshotCalled, false);

      const payload = parseEmitted(logs, marker);
      assert.equal(payload.ok, false);
      assert.match(payload.error ?? '', /Blocked popup navigation.*169\.254\.169\.254/);
    }
  });

  test('DNS pre-flight rejects private, loopback, metadata, empty, and failing DNS resolutions before spawning', async () => {
    // Public A + AAAA allowed
    assert.equal(
      await validateEgoUrlWithDns('https://example.com/page', {
        lookup: async () => [
          {address: '93.184.216.34', family: 4},
          {address: '2606:2800:220:1:248:1893:25c8:1946', family: 6},
        ],
      }),
      'https://example.com/page',
    );

    // Private / loopback / link-local / NAT64 / 6to4 / mixed records blocked by default
    const blockedDnsCases: readonly (readonly {address: string; family: number}[])[] = [
      [{address: '127.0.0.1', family: 4}],
      [{address: '::1', family: 6}],
      [{address: '10.0.0.8', family: 4}],
      [{address: '192.168.1.5', family: 4}],
      [{address: 'fe81::1', family: 6}],
      [{address: '64:ff9b::127.0.0.1', family: 6}],
      [{address: '2002:7f00:1::1', family: 6}],
      [
        {address: '93.184.216.34', family: 4},
        {address: '127.0.0.1', family: 4},
      ],
    ];
    for (const records of blockedDnsCases) {
      let runnerCalled = false;
      const [tool] = egoTools(() => {}, {
        lookup: async () => records,
        runner: async () => {
          runnerCalled = true;
          return {exitCode: 0, stdout: '', stderr: ''};
        },
      });
      await assert.rejects(
        () => tool.execute({action: 'open', url: 'https://rebind.example.test/'}, DUMMY_API, BACKGROUND_CONTEXT),
        /Blocked private, loopback, or reserved IP/,
      );
      assert.equal(runnerCalled, false);
    }

    // Cloud metadata IPs resolved via DNS are ALWAYS blocked, even with allowPrivateUrls: true
    const metadataDnsCases = [
      '169.254.169.254',
      '100.100.100.200',
      'fd00:ec2::254',
      '::ffff:169.254.169.254',
      '64:ff9b::169.254.169.254',
      '2002:a9fe:a9fe::1',
    ];
    for (const addr of metadataDnsCases) {
      let runnerCalled = false;
      const [tool] = egoTools(() => {}, {
        allowPrivateUrls: true,
        lookup: async () => [{address: addr, family: addr.includes(':') ? 6 : 4}],
        runner: async () => {
          runnerCalled = true;
          return {exitCode: 0, stdout: '', stderr: ''};
        },
      });
      await assert.rejects(
        () => tool.execute({action: 'open', url: 'https://imds.example.test/'}, DUMMY_API, BACKGROUND_CONTEXT),
        /Blocked cloud metadata IP/,
      );
      assert.equal(runnerCalled, false);
    }

    // allowPrivateUrls: true allows loopback DNS resolution while host-only flag cannot be forged by model args
    assert.equal(
      await validateEgoUrlWithDns('https://dev.example.test/', {
        allowPrivateUrls: true,
        lookup: async () => [{address: '127.0.0.1', family: 4}],
      }),
      'https://dev.example.test/',
    );
    const validatedForged = validateEgoInput({
      action: 'open',
      url: 'https://example.com',
      allowPrivateUrls: true,
    });
    assert.equal(validatedForged.allowPrivateUrls, false);

    // DNS failure and empty results fail closed without spawning
    await assert.rejects(
      () => validateEgoUrlWithDns('https://missing.example.test/', {lookup: async () => []}),
      /DNS lookup returned no addresses/,
    );
    await assert.rejects(
      () =>
        validateEgoUrlWithDns('https://error.example.test/', {
          lookup: async () => {
            throw new Error('ENOTFOUND');
          },
        }),
      /DNS lookup failed.*ENOTFOUND/,
    );
  });
});

describe('runEgoProcess real child_process boundary', () => {
  test('passes UTF-8 stdin without shell, handles ENOENT, timeout, abort, and caps stream memory', async () => {
    // 1. UTF-8 stdin roundtrip via Node directly (shell: false)
    const ok = await runEgoProcess({
      executable: process.execPath,
      args: ['--input-type=module'],
      stdin: 'console.error("中文输出:" + JSON.stringify({ok: true}));\n',
      timeoutMs: 5_000,
    });
    assert.equal(ok.exitCode, 0);
    assert.ok(ok.stderr.includes('中文输出:{"ok":true}'));

    // 2. Missing binary returns ENOENT cleanly
    const missing = await runEgoProcess({
      executable: '__nonexistent_ego_browser_binary_xyz__',
      args: ['nodejs'],
      stdin: '',
      timeoutMs: 5_000,
    });
    assert.equal(missing.spawnErrorCode, 'ENOENT');

    // 3. Timeout kills hanging child promptly
    const started = Date.now();
    const timedOut = await runEgoProcess({
      executable: process.execPath,
      args: ['--input-type=module'],
      stdin: 'setInterval(() => {}, 10_000);\n',
      timeoutMs: 300,
    });
    assert.equal(timedOut.timedOut, true);
    assert.ok(Date.now() - started < 5_000, 'timed out child must exit promptly');

    // 4. Already-aborted signal returns immediately without spawning
    const preAborted = new AbortController();
    preAborted.abort();
    const immediateAbort = await runEgoProcess({
      executable: '__never_spawned__',
      args: [],
      stdin: '',
      timeoutMs: 5_000,
      signal: preAborted.signal,
    });
    assert.equal(immediateAbort.aborted, true);
    assert.equal(immediateAbort.spawnErrorCode, undefined);

    // 5. Mid-flight abort via AbortSignal terminates child
    const ac = new AbortController();
    const runningPromise = runEgoProcess({
      executable: process.execPath,
      args: ['--input-type=module'],
      stdin: 'setInterval(() => {}, 10_000);\n',
      timeoutMs: 10_000,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 150);
    const abortedRes = await runningPromise;
    assert.equal(abortedRes.aborted, true);

    // 6. Oversized output is bounded to 512 KiB per stream
    const capped = await runEgoProcess({
      executable: process.execPath,
      args: ['--input-type=module'],
      stdin: 'process.stdout.write("A".repeat(700 * 1024));\n',
      timeoutMs: 5_000,
    });
    assert.equal(capped.exitCode, 0);
    assert.equal(Buffer.byteLength(capped.stdout, 'utf8'), 512 * 1024);
  });
});
