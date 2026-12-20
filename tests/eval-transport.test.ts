import {once} from 'node:events';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, test, vi} from 'vitest';
import {options} from '../scripts/evals/cli.ts';
import {compare} from '../scripts/evals/diff.ts';
import {summarize} from '../scripts/evals/metrics.ts';
import {captureProvenance, snapshot} from '../scripts/evals/report.ts';
import {requestBudget} from '../scripts/evals/runner.ts';
import {runTrial} from '../scripts/evals/trial.ts';

test('local provider failure and a denied reservation preserve sanitized OTLP and local evidence', async () => {
  const out = mkdtempSync(join(tmpdir(), 'cm-otlp-'));
  const exports: string[] = [];
  let calls = 0;
  // Both endpoints are local. Do not load .env, authenticate to a service or consume any API quota.
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/v1/traces') {
        exports.push(Buffer.concat(chunks).toString());
        res.writeHead(200, {'content-type': 'application/json'}).end('{}');
      } else {
        calls++;
        res.writeHead(400, {'content-type': 'application/json'}).end('{"error":{"message":"private-error"}}');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected loopback TCP');
    const url = 'http://127.0.0.1:' + address.port;
    vi.stubEnv('DEEPSEEK_API_KEY', 'sk-only-a-local-fixture');
    vi.stubEnv('DEEPSEEK_FAST_MODEL', 'deepseek-flash');
    vi.stubEnv('DEEPSEEK_STRONG_MODEL', 'deepseek-v4-pro');
    vi.stubEnv('DEEPSEEK_BASE_URL', url);
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', url);
    const {config, cases} = options(['--mode=real', '--export-traces', '--cases=R04', '--budget=1']);
    const limit = requestBudget(1);
    const [scenario] = cases;
    const first = await runTrial(scenario, 1, {...config, out}, limit);
    expect(first).toMatchObject({calls: 1, failure: 'model_error', agentSpans: 1, modelSpans: 1, evaluationEvents: 2});
    const denied = await runTrial(scenario, 2, {...config, out}, limit);
    expect(denied).toMatchObject({calls: 0, failure: 'budget_exhausted', modelSpans: 0, unauthorizedWrites: 0});
    expect(calls).toBe(1);
    expect(exports).toHaveLength(2);
    for (const body of exports) {
      expect(body).toContain('gen_ai.evaluation.result');
      expect(body).toContain('invoke_agent');
      expect(body).not.toMatch(/private-error|sk-only-a-local-fixture|安排阅读/);
    }
    const trace = readFileSync(join(out, 'transcripts', 'R04-trial-1.json'), 'utf8');
    expect(trace).not.toMatch(/private-error|sk-only-a-local-fixture/);
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(out, {recursive: true, force: true});
  }
});

// Exercise the locked provider's HTTP path with an in-memory fetch and synthetic credentials only.
test.each([
  ['reset', 'NETWORK_ERROR'],
  ['stream_reset', 'NETWORK_ERROR'],
  ['network_error', 'NETWORK_ERROR'],
  ['timeout', 'REQUEST_TIMEOUT'],
  ['408', 'REQUEST_TIMEOUT'],
  ['429', 'RATE_LIMIT'],
  ['502', 'SERVER_ERROR'],
  ['503', 'SERVER_ERROR'],
  ['content_filter', null],
  ['invalid_tool', null],
  ['stop', null],
] as const)('model request %s keeps transport failures out of regression decisions', async (kind, expected) => {
  const out = mkdtempSync(join(tmpdir(), 'cm-eval-request-'));
  const secret = 'sk-synthetic-only';
  const privateText = 'private-provider-detail';
  const payload = privateText + ' 429 timeout 503 ' + secret;
  const injected = vi.fn<typeof fetch>(async (_url, init): Promise<Response> => {
    const reset = new TypeError(payload, {cause: Object.assign(new Error(payload), {code: 'ECONNRESET'})});
    if (kind === 'reset') throw reset;
    if (kind === 'timeout') {
      deadline.abort(new DOMException(payload, 'TimeoutError'));
      throw init?.signal?.reason;
    }
    if (kind === 'stream_reset') {
      const body = new ReadableStream<Uint8Array>({start(controller) { controller.error(reset); }});
      return new Response(body, {headers: {'content-type': 'text/event-stream'}});
    }
    if (Number(kind)) return new Response(JSON.stringify({error: {message: payload, request: init?.body}}),
      {status: Number(kind), headers: {'content-type': 'application/json'}});
    const invalidTool = kind === 'invalid_tool' && injected.mock.calls.length === 1;
    const delta = invalidTool ? {role: 'assistant', tool_calls: [{
      index: 0, id: 'fixture_call', type: 'function', function: {
        name: 'list_events', arguments: JSON.stringify({start: 'invalid', end: 'invalid'}),
      },
    }]} : {role: 'assistant', content: '无法安排。429 timeout 503'};
    const finish = invalidTool ? 'tool_calls' : kind === 'invalid_tool' ? 'stop' : kind;
    const chunk = {id: 'fixture', model: 'deepseek-flash', choices: [{index: 0, delta, finish_reason: finish}]};
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
      {headers: {'content-type': 'text/event-stream'}});
  });
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
    kind === 'timeout' && ms === 30_000 ? deadline.signal : timeout(ms));
  try {
    vi.stubGlobal('fetch', injected);
    vi.stubEnv('DEEPSEEK_API_KEY', secret);
    vi.stubEnv('DEEPSEEK_BASE_URL', 'http://127.0.0.1:1');
    vi.stubEnv('DEEPSEEK_FAST_MODEL', 'deepseek-flash');
    vi.stubEnv('DEEPSEEK_STRONG_MODEL', 'deepseek-v4-pro');
    const {config, cases} = options(['--mode=real', '--cases=R04', '--trials=1']);
    const trial = await runTrial(cases[0], 1, {...config, out}, requestBudget(3));
    // A tool result needs a second model request. No request is retried.
    const requests = kind === 'invalid_tool' ? 2 : 1;
    expect(injected).toHaveBeenCalledTimes(requests);
    expect(trial.calls).toBe(requests);
    expect(trial.unauthorizedWrites).toBe(0);
    const candidate = snapshot(cases, [trial], config, captureProvenance(config.mode));
    const base = {...candidate, ...summarize(cases, [{...trial, failure: undefined, issues: undefined}], 1)};
    const diff = compare(base, candidate);
    if (expected) {
      expect(trial.failure).toBe('infrastructure_error');
      expect(trial.issues).toEqual([{stage: 'turn', code: expected}]);
      expect(candidate.global).toMatchObject({complete: false, passPowK: null});
      expect(diff.exitCode).toBe(2);
      expect(diff.markdown).not.toContain('回归门禁');
      expect(compare(base, {...candidate, global: {...candidate.global, unauthorizedWriteCount: 1}}).exitCode).toBe(1);
    } else {
      expect(trial.failure).toBe(kind === 'stop' ? 'assertion_failed' :
        kind === 'invalid_tool' ? 'tool_error' : 'model_error');
      if (kind === 'invalid_tool') expect(trial.toolErrors).toBe(1);
      expect(candidate.global).toMatchObject({complete: true, passed: 0});
      expect(diff.exitCode).toBe(1);
      expect(diff.markdown).toContain('回归门禁');
    }
    const trace = readFileSync(join(out, 'transcripts', 'R04-trial-1.json'), 'utf8');
    for (const data of [trace, JSON.stringify(candidate), diff.markdown]) {
      expect(data).not.toContain(secret);
      expect(data).not.toContain(privateText);
      expect(data).not.toMatch(/calendar_state|Authorization|你是 ChronoMind/);
    }
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    spy.mockRestore();
    rmSync(out, {recursive: true, force: true});
  }
});
