import assert from 'node:assert/strict';
import {describe, test} from 'vitest';
import {nowInDefaultZone} from '../src/core/calendar-time.ts';
import {
  CalendarEventSchema,
  DEFAULT_HARD_PREFERENCES,
  HardPreferencesSchema,
  ToLearnItemSchema,
} from '../src/core/schemas.ts';
import {
  MockFeishuCalendarAdapter,
  MockFeishuMessagingAdapter,
  MockNotionKnowledgeAdapter,
} from '../src/adapters/mocks.ts';
import {ExternalRateLimitError, createResilientExecutor} from '../src/adapters/resilience.ts';
import {createHybridSearchProvider} from '../src/adapters/search-provider.ts';

describe('core zod schemas', () => {
  test('validates default hard preferences and rejects inverted slot bounds or malformed windows', () => {
    const parsed = HardPreferencesSchema.parse(DEFAULT_HARD_PREFERENCES);
    assert.equal(parsed.dailyCapMinutes, 120);

    assert.throws(() =>
      HardPreferencesSchema.parse({
        ...DEFAULT_HARD_PREFERENCES,
        slotMinMinutes: 60,
        slotMaxMinutes: 30,
      }),
    );

    assert.throws(() =>
      HardPreferencesSchema.parse({
        ...DEFAULT_HARD_PREFERENCES,
        deepWorkWindows: [{start: '25:00', end: '26:00'}],
      }),
    );
  });

  test('rejects out-of-range ToLearnItem estMinutes and invalid difficulty', () => {
    assert.throws(() =>
      ToLearnItemSchema.parse({
        id: 't1',
        topic: 'Raft',
        status: 'Backlog',
        difficulty: 'L4',
        estMinutes: 45,
      }),
    );
    assert.throws(() =>
      ToLearnItemSchema.parse({
        id: 't1',
        topic: 'Raft',
        status: 'Backlog',
        difficulty: 'L2',
        estMinutes: 5,
      }),
    );
  });
});

describe('external port mocks and resilience', () => {
  test('both calendars reject malformed, empty and inverted windows even with no events', async () => {
    const calendar = new MockFeishuCalendarAdapter();
    const start = '2026-12-12T09:00:00+08:00', end = '2026-12-12T10:00:00+08:00';
    for (const count of [0, 1]) {
      if (count) {
        calendar.seedPrimaryEvent({id: 'p', title: 'Meeting', start, end, timeZone: 'Etc/GMT-8'});
        await calendar.createStudyEvent({title: 'Study', start, end, idempotencyKey: 'create'});
      }
      for (const list of ['listPrimaryEvents', 'listStudyEvents'] as const) {
        await assert.rejects(calendar[list]({startIso: end, endIso: start}), /结束时间必须晚于开始时间/);
        await assert.rejects(calendar[list]({startIso: start, endIso: start}), /结束时间必须晚于开始时间/);
        await assert.rejects(calendar[list]({startIso: 'bad', endIso: end}), /含时区偏移/);
        assert.equal((await calendar[list]({startIso: start, endIso: end})).length, count);
      }
    }
  });

  test('calendar seeds, queries, mutations and idempotent replays return independent snapshots', async () => {
    const calendar = new MockFeishuCalendarAdapter();
    const start = '2026-12-12T09:00:00+08:00', end = '2026-12-12T10:00:00+08:00';
    const window = {startIso: start, endIso: end};
    const seed = calendar.seedPrimaryEvent({id: 'p', title: 'Meeting', start, end, timeZone: 'Etc/GMT-8'});
    seed.title = 'edited';
    const [meeting] = await calendar.listPrimaryEvents(window);
    assert.equal(meeting.title, 'Meeting');
    meeting.title = 'changed';
    assert.equal((await calendar.listPrimaryEvents(window))[0].title, 'Meeting');
    const input = {title: 'Study', start, end, idempotencyKey: 'create'};
    const created = await calendar.createStudyEvent(input);
    created.title = 'edited';
    const replay = await calendar.createStudyEvent(input);
    assert.equal(replay.title, 'Study');
    replay.title = 'changed';
    assert.equal((await calendar.listStudyEvents(window))[0].title, 'Study');
    const updated = await calendar.updateStudyEvent(created.id, {title: 'Updated'}, 'update');
    updated.title = 'edited';
    (await calendar.listStudyEvents(window))[0].title = 'changed';
    assert.equal((await calendar.updateStudyEvent(created.id, {}, 'update')).title, 'Updated');
  });

  test('calendar accepts UTC+8 clock output and preserves millisecond boundaries', async () => {
    const calendar = new MockFeishuCalendarAdapter();
    const start = nowInDefaultZone(Date.parse('2026-12-12T01:00:00Z'));
    const end = '2026-12-12T01:00:00.001Z';
    const event = await calendar.createStudyEvent({title: 'Study', start, end, idempotencyKey: 'ms'});
    assert.deepEqual(await calendar.listStudyEvents({startIso: start, endIso: end}), [event]);
    assert.deepEqual(await calendar.listStudyEvents({startIso: end, endIso: '2026-12-12T01:00:01Z'}), []);
    for (const invalid of ['2026-02-30T00:00:00.001Z', '2026-12-12T01:00:00.000', end]) {
      assert.equal(CalendarEventSchema.safeParse({...event, start: invalid}).success, false);
      await assert.rejects(calendar.updateStudyEvent(event.id, {start: invalid}, 'bad'));
    }
    assert.deepEqual(await calendar.listStudyEvents({startIso: start, endIso: end}), [event]);
  });

  test('MockFeishuCalendarAdapter enforces primary read-only isolation and study sub-calendar idempotency', async () => {
    const calendar = new MockFeishuCalendarAdapter();
    const meeting = calendar.seedPrimaryEvent({
      id: 'primary-mtg-1',
      title: 'Team Standup',
      start: '2026-12-12T10:00:00+08:00',
      end: '2026-12-12T10:30:00+08:00',
      timeZone: 'Etc/GMT-8',
    });

    await assert.rejects(
      () => calendar.updateStudyEvent(meeting.id, {title: 'Hijacked'}, 'idem-u1'),
      /read-only primary calendar/,
    );
    await assert.rejects(
      () => calendar.deleteStudyEvent(meeting.id, 'idem-d1'),
      /read-only primary calendar/,
    );

    const first = await calendar.createStudyEvent({
      title: 'Study Raft Election',
      start: '2026-12-12T14:30:00+08:00',
      end: '2026-12-12T15:15:00+08:00',
      idempotencyKey: 'cal:create:task-1:v1',
    });
    const replay = await calendar.createStudyEvent({
      title: 'Study Raft Election',
      start: '2026-12-12T14:30:00+08:00',
      end: '2026-12-12T15:15:00+08:00',
      idempotencyKey: 'cal:create:task-1:v1',
    });

    assert.equal(first.id, replay.id);
    assert.equal(first.calendarId, calendar.studyCalendarId);
    const listed = await calendar.listStudyEvents({
      startIso: '2026-12-12T00:00:00+08:00',
      endIso: '2026-12-13T00:00:00+08:00',
    });
    assert.equal(listed.length, 1);
  });

  test('MockFeishuMessagingAdapter deduplicates outbound sends by idempotencyKey and dispatches inbound events', async () => {
    const msg = new MockFeishuMessagingAdapter();
    const received: string[] = [];
    const unsubscribe = await msg.subscribe(async ev => {
      received.push(ev.eventId);
    });

    const a = await msg.sendText('u1', 'hello', 'send-1');
    const b = await msg.sendText('u1', 'hello', 'send-1');
    assert.equal(a.messageId, b.messageId);
    assert.equal(msg.sent.length, 1);

    await msg.emitInbound({
      eventId: 'ev-101',
      kind: 'text_message',
      senderId: 'u1',
      text: '帮我安排学习',
      receivedAt: '2026-12-12T09:00:00+08:00',
    });
    assert.deepEqual(received, ['ev-101']);
    await unsubscribe();
  });

  test('MockNotionKnowledgeAdapter + Bottleneck/Cockatiel recovers from transient 429 and fails cleanly once exhausted', async () => {
    const notion = new MockNotionKnowledgeAdapter();
    const executor = createResilientExecutor({
      minTimeMs: 5,
      maxAttempts: 3,
      initialDelayMs: 5,
      maxDelayMs: 20,
      breakerThreshold: 10,
    });
    try {
      notion.injectRateLimitFailures(2);
      const created = await executor.execute(() =>
        notion.createToLearn(
          {topic: 'MCP Transport', difficulty: 'L2', estMinutes: 40, prerequisites: ['JSON-RPC']},
          'notion:create:mcp',
        ),
      );
      assert.equal(created.topic, 'MCP Transport');

      // Exhaust retries (4 consecutive 429s > maxAttempts=3)
      notion.injectRateLimitFailures(4);
      await assert.rejects(() => executor.execute(() => notion.listToLearn()), ExternalRateLimitError);
    } finally {
      await executor.stop();
    }
  });

  test('HybridSearchProvider prefers Tavily when configured and degrades cleanly to web_tools on Tavily failure', async () => {
    const tavilyOk = createHybridSearchProvider({
      tavilyApiKey: 'tvly-test-key',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                title: 'Pi Durable Architecture',
                url: 'https://pi.dev/durable',
                content: 'Write-ahead checkpointing for long-running agents.',
                score: 0.94,
              },
            ],
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        ),
    });

    const primaryRes = await tavilyOk.search({query: 'pi durable'});
    assert.equal(primaryRes.provider, 'tavily');
    assert.equal(primaryRes.degraded, false);
    assert.equal(primaryRes.hits.length, 1);

    const bingHtml = `
      <ol id="b_results">
        <li class="b_algo">
          <h2><a href="https://example.com/raft">Raft Paper Summary</a></h2>
          <div class="b_caption"><p>Consensus algorithm overview.</p></div>
        </li>
      </ol>
    `;
    const tavilyDegraded = createHybridSearchProvider({
      tavilyApiKey: 'tvly-test-key',
      fetchFn: async () => new Response('rate limited', {status: 429}),
      webToolsDeps: {
        fetch: async () => new Response(bingHtml, {status: 200, headers: {'content-type': 'text/html'}}),
      },
    });

    const degradedRes = await tavilyDegraded.search({query: 'raft consensus'});
    assert.equal(degradedRes.provider, 'web_tools');
    assert.equal(degradedRes.degraded, true);
    assert.match(degradedRes.degradedReason ?? '', /429/);
    assert.equal(degradedRes.hits[0]?.url, 'https://example.com/raft');
  });
});
