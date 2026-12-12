import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import type {ConversationId} from '@earendil-works/pi-durable';
import {describe, test} from 'vitest';
import {
  CloudflareDoRuntimeAdapter,
  startChronoMindHost,
} from '../src/runtime/host.ts';
import {createFoundationAgentChange, createFoundationExtension} from '../src/control-plane/foundation-agent.ts';

describe('ChronoMind pi-durable host foundation', () => {
  test('enforces single-host exclusive SQLite lock, rejects mixed modes, and persists durable conversations across restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-host-'));
    try {
      const host1 = await startChronoMindHost(
        {mode: 'offline', data: dir, port: 0},
        {telemetryMode: 'memory'},
      );

      let convId: ConversationId;
      try {
        // Second host against the same data directory must fail immediately due to host.lock.sqlite.
        await assert.rejects(
          () => startChronoMindHost({mode: 'offline', data: dir, port: 0}, {telemetryMode: 'noop'}),
          /Store is already in use/,
        );

        const ext = createFoundationExtension(() => {}, {offline: true});
        const conv = await host1.harness.createConversation(
          {ownership: {kind: 'ownerless'}, agent: createFoundationAgentChange(host1.fastModel, ext)},
          ctx,
        );
        convId = conv.id;
        host1.store.setMeta('test_checkpoint', 'saved-before-restart');
      } finally {
        await host1.close();
      }

      // Mixing offline and deepseek in the same data directory must fail closed.
      await assert.rejects(
        () =>
          startChronoMindHost(
            {mode: 'deepseek', data: dir, port: 0},
            {env: {DEEPSEEK_API_KEY: 'sk-test'}, telemetryMode: 'noop'},
          ),
        /Cannot mix offline and real-model mode/,
      );

      // Reopening in offline mode restores durable conversation and control-plane metadata.
      const host2 = await startChronoMindHost(
        {mode: 'offline', data: dir, port: 0},
        {telemetryMode: 'noop'},
      );
      try {
        const reopened = await host2.harness.conversation(convId, ctx);
        assert.ok(reopened);
        assert.equal(host2.store.getMeta('test_checkpoint'), 'saved-before-restart');
      } finally {
        await host2.close();
      }
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('CloudflareDoRuntimeAdapter explicitly guards unattached cloud binding', async () => {
    const cf = new CloudflareDoRuntimeAdapter();
    assert.equal(cf.kind, 'cloudflare-do');
    await assert.rejects(() => cf.openStorage(), /Cloudflare Durable Object SQLite binding/);
  });
});
