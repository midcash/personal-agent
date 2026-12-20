import {once} from 'node:events';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, test, vi} from 'vitest';
import {options} from '../scripts/evals/cli.ts';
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
