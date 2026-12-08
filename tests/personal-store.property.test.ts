import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import fc from 'fast-check';
import {inRange} from '../durable_mvp/calendar.ts';
import {DEFAULT_TIME_ZONE, instant, zonedClock} from '../durable_mvp/calendar-time.ts';
import {
  openPersonalStore,
  type CalendarEvent,
  type CalendarResult,
  type PersonalStore,
} from '../durable_mvp/personal-store.ts';
import {pbtParams} from './pbt-config.ts';

const WINDOW_SIZE = 4;
const BASE_MS = Date.parse('2026-12-01T08:00:00+08:00');
const SLOT_MS = 60 * 60 * 1000;
const UTC8_CLOCK = zonedClock(DEFAULT_TIME_ZONE);

function slotIso(slot: number): string {
  return UTC8_CLOCK.format(BASE_MS + slot * SLOT_MS);
}

function eventsOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return instant(aStart) < instant(bEnd) && instant(aEnd) > instant(bStart);
}

function eventEqual(a: CalendarEvent, b: CalendarEvent | undefined): boolean {
  if (!b) return false;
  return a.id === b.id && a.title === b.title && a.start === b.start && a.end === b.end && a.timeZone === b.timeZone;
}

interface ModelPending {
  readonly confirmationId: string;
  readonly event: CalendarEvent;
  conflicts: CalendarEvent[];
  authorized: boolean;
  readonly updateId?: string;
  readonly original?: CalendarEvent;
  result?: CalendarResult;
}

interface RecordedCalendarOp {
  readonly opKey: string;
  readonly conversationId: number;
  readonly taskId: number;
  readonly callId: string;
  readonly kind: 'write' | 'delete';
  readonly updating: boolean;
  readonly expected: CalendarResult;
}

interface StoreModel {
  nowMs: number;
  opSeq: number;
  // Ordered list preserves SQLite insertion order (`ORDER BY seq ASC`).
  events: CalendarEvent[];
  // Map insertion order matches `calendar_pending.seq ASC`.
  pending: Map<string, ModelPending>;
  // Resolved confirmation IDs evicted by `pendingResolvedWindow`.
  evictedPendingIds: Set<string>;
  // Bounded FIFO tracking exact keys still inside operationHistoryWindow.
  calendarOpOrder: string[];
  calendarOps: Map<string, RecordedCalendarOp>;
  // Bounded FIFO tracking exact keys still inside requestDedupWindow.
  requestDedupOrder: string[];
  requestDedup: Map<string, string>;
  // Notes + bounded note_operations window.
  notes: Map<string, {content: string; lastOpKey: string}>;
  noteOpOrder: string[];
  noteOpSet: Set<string>;
}

function createModel(): StoreModel {
  return {
    nowMs: Date.parse('2026-12-01T00:00:00Z'),
    opSeq: 1,
    events: [],
    pending: new Map(),
    evictedPendingIds: new Set(),
    calendarOpOrder: [],
    calendarOps: new Map(),
    requestDedupOrder: [],
    requestDedup: new Map(),
    notes: new Map(),
    noteOpOrder: [],
    noteOpSet: new Set(),
  };
}

function resolveModelPending(model: StoreModel, pending: ModelPending, result: CalendarResult): void {
  pending.result = result;
  // Mirrors SQLite `pruneResolvedPending()`: keep newest WINDOW_SIZE resolved rows by creation `seq`,
  // never evicting open (`result === undefined`) pending entries.
  const resolvedIds = [...model.pending.values()]
    .filter(p => p.result !== undefined)
    .map(p => p.confirmationId);
  while (resolvedIds.length > WINDOW_SIZE) {
    const oldestResolvedId = resolvedIds.shift()!;
    model.pending.delete(oldestResolvedId);
    model.evictedPendingIds.add(oldestResolvedId);
  }
}

function nextOp(model: StoreModel) {
  const seq = model.opSeq++;
  const conversationId = 1 + (seq % 2);
  const taskId = seq;
  const callId = `call-${seq}`;
  return {conversationId, taskId, callId, opKey: `${conversationId}:${taskId}:${callId}`};
}

function recordCalendarOp(model: StoreModel, op: RecordedCalendarOp): void {
  model.calendarOpOrder.push(op.opKey);
  model.calendarOps.set(op.opKey, op);
  while (model.calendarOpOrder.length > WINDOW_SIZE) {
    const evicted = model.calendarOpOrder.shift()!;
    model.calendarOps.delete(evicted);
  }
}

function recordRequestDedup(model: StoreModel, key: string, text: string): void {
  model.requestDedupOrder.push(key);
  model.requestDedup.set(key, text);
  while (model.requestDedupOrder.length > WINDOW_SIZE) {
    const evicted = model.requestDedupOrder.shift()!;
    model.requestDedup.delete(evicted);
  }
}

function removeRequestDedup(model: StoreModel, key: string): void {
  if (!model.requestDedup.delete(key)) return;
  const idx = model.requestDedupOrder.indexOf(key);
  if (idx !== -1) model.requestDedupOrder.splice(idx, 1);
}

function modelOverlaps(model: StoreModel, start: string, end: string, excludeId?: string): CalendarEvent[] {
  return model.events.filter(e => e.id !== excludeId && eventsOverlap(start, end, e.start, e.end));
}

function assertStoreMatchesModel(model: StoreModel, store: PersonalStore): void {
  const actualEvents = store.allCalendarEvents();
  assert.deepEqual(actualEvents, model.events);

  // Open (unresolved) pending items must never be pruned by sliding window cleanup,
  // while evicted resolved pending items must no longer appear in the snapshot.
  const snapshot = store.getCalendarSnapshot();
  for (const [confirmationId, pending] of model.pending) {
    if (pending.result === undefined) {
      const actualPending = snapshot.pending[confirmationId];
      assert.ok(actualPending, `Open pending confirmation ${confirmationId} was unexpectedly pruned`);
      assert.equal(actualPending.authorized, pending.authorized);
      assert.deepEqual(actualPending.event, pending.event);
      assert.deepEqual(actualPending.conflicts, pending.conflicts);
    }
  }
  for (const evictedId of model.evictedPendingIds) {
    assert.equal(snapshot.pending[evictedId], undefined, `Evicted pending ${evictedId} unexpectedly remained in snapshot`);
  }
}

type StoreCommand = fc.Command<StoreModel, PersonalStore>;

function createEventCommand(title: string, startSlot: number, durationSlots: number): StoreCommand {
  const start = slotIso(startSlot);
  const end = slotIso(startSlot + durationSlots);
  return {
    check: () => true,
    run(model, store) {
      model.nowMs += 1000;
      const op = nextOp(model);
      const overlaps = modelOverlaps(model, start, end);
      const outcome = store.runCalendarWrite({
        updating: false,
        input: {title, start, end, timeZone: DEFAULT_TIME_ZONE},
        conversationId: op.conversationId,
        taskId: op.taskId,
        callId: op.callId,
      });

      if (overlaps.length > 0) {
        assert.equal(outcome.status, 'needs_confirmation');
        assert.deepEqual(outcome.conflicts, overlaps);
        assert.equal(outcome.event.title, title.trim());
        assert.equal(outcome.event.start, start);
        assert.equal(outcome.event.end, end);
        model.pending.set(outcome.confirmationId, {
          confirmationId: outcome.confirmationId,
          event: outcome.event,
          conflicts: overlaps,
          authorized: false,
        });
      } else {
        assert.equal(outcome.status, 'created');
        assert.equal(outcome.event.title, title.trim());
        assert.equal(outcome.event.start, start);
        assert.equal(outcome.event.end, end);
        model.events.push(outcome.event);
      }

      recordCalendarOp(model, {
        opKey: op.opKey,
        conversationId: op.conversationId,
        taskId: op.taskId,
        callId: op.callId,
        kind: 'write',
        updating: false,
        expected: outcome,
      });
      assertStoreMatchesModel(model, store);
    },
    toString: () => `Create(${JSON.stringify(title)}, slot ${startSlot}..${startSlot + durationSlots})`,
  };
}

function updateEventCommand(
  targetIndex: number,
  useMissingId: boolean,
  newTitle: string | undefined,
  newStartSlot: number | undefined,
  newDurationSlots: number,
): StoreCommand {
  return {
    check: model => useMissingId || model.events.length > 0,
    run(model, store) {
      model.nowMs += 1000;
      const op = nextOp(model);
      const target = useMissingId ? undefined : model.events[targetIndex % model.events.length];
      const eventId = target ? target.id : 'missing-event-id';

      const input: {eventId: string; title?: string; start?: string; end?: string} = {eventId};
      if (newTitle !== undefined) input.title = newTitle;
      if (newStartSlot !== undefined) {
        input.start = slotIso(newStartSlot);
        input.end = slotIso(newStartSlot + newDurationSlots);
      }

      const outcome = store.runCalendarWrite({
        updating: true,
        input,
        conversationId: op.conversationId,
        taskId: op.taskId,
        callId: op.callId,
      });

      if (!target) {
        assert.deepEqual(outcome, {status: 'not_found', eventId});
      } else {
        const nextTitle = (newTitle !== undefined ? newTitle : target.title).trim();
        const nextStart = input.start ?? target.start;
        const nextEnd = input.end ?? target.end;
        const candidate: CalendarEvent = {
          id: target.id,
          title: nextTitle,
          start: nextStart,
          end: nextEnd,
          timeZone: target.timeZone,
        };
        const overlaps = modelOverlaps(model, nextStart, nextEnd, target.id);
        if (overlaps.length > 0) {
          assert.equal(outcome.status, 'needs_confirmation');
          assert.deepEqual(outcome.conflicts, overlaps);
          assert.deepEqual(outcome.event, candidate);
          model.pending.set(outcome.confirmationId, {
            confirmationId: outcome.confirmationId,
            event: candidate,
            conflicts: overlaps,
            authorized: false,
            updateId: target.id,
            original: target,
          });
        } else {
          assert.deepEqual(outcome, {status: 'updated', event: candidate});
          const idx = model.events.findIndex(e => e.id === target.id);
          model.events[idx] = candidate;
        }
      }

      recordCalendarOp(model, {
        opKey: op.opKey,
        conversationId: op.conversationId,
        taskId: op.taskId,
        callId: op.callId,
        kind: 'write',
        updating: true,
        expected: outcome,
      });
      assertStoreMatchesModel(model, store);
    },
    toString: () =>
      `Update(${useMissingId ? 'missing' : `#${targetIndex}`}, title=${JSON.stringify(newTitle)}, startSlot=${String(newStartSlot)}+${newDurationSlots})`,
  };
}

function deleteEventCommand(targetIndex: number, useMissingId: boolean): StoreCommand {
  return {
    check: model => useMissingId || model.events.length > 0,
    run(model, store) {
      model.nowMs += 1000;
      const op = nextOp(model);
      const target = useMissingId ? undefined : model.events[targetIndex % model.events.length];
      const eventId = target ? target.id : 'missing-delete-id';

      const outcome = store.deleteCalendarEvent({
        eventId,
        conversationId: op.conversationId,
        taskId: op.taskId,
        callId: op.callId,
      });

      if (!target) {
        assert.deepEqual(outcome, {status: 'not_found', eventId});
      } else {
        assert.deepEqual(outcome, {status: 'deleted', event: target});
        model.events = model.events.filter(e => e.id !== target.id);
      }

      recordCalendarOp(model, {
        opKey: op.opKey,
        conversationId: op.conversationId,
        taskId: op.taskId,
        callId: op.callId,
        kind: 'delete',
        updating: false,
        expected: outcome,
      });
      assertStoreMatchesModel(model, store);
    },
    toString: () => `Delete(${useMissingId ? 'missing' : `#${targetIndex}`})`,
  };
}

function authorizePendingCommand(pendingIndex: number, rollback: boolean): StoreCommand {
  return {
    check: model => model.pending.size > 0 || model.evictedPendingIds.size > 0,
    run(model, store) {
      model.nowMs += 1000;
      const allIds = [...model.pending.keys(), ...model.evictedPendingIds];
      const confirmationId = allIds[pendingIndex % allIds.length];
      const pending = model.pending.get(confirmationId);
      const reqId = `auth-${model.opSeq++}`;
      const convId = 1;
      const text = `确认重叠 ${confirmationId}`;
      const dedupKey = `${convId}:${reqId}`;

      const res = store.beginPromptRequest(convId, reqId, text);
      assert.equal(res.status, 'inserted');
      assert.equal(res.confirmationId, confirmationId);

      const shouldChange = pending !== undefined && pending.result === undefined && !pending.authorized;
      assert.equal(res.authorizedChanged, shouldChange);

      if (rollback) {
        store.rollbackPromptRequest(convId, reqId, res.authorizedChanged ? confirmationId : undefined);
      } else {
        recordRequestDedup(model, dedupKey, text);
        if (shouldChange && pending) pending.authorized = true;
      }

      assertStoreMatchesModel(model, store);
    },
    toString: () => `AuthorizePending(#${pendingIndex}, rollback=${rollback})`,
  };
}

function confirmPendingCommand(pendingIndex: number): StoreCommand {
  return {
    check: model => model.pending.size > 0 || model.evictedPendingIds.size > 0,
    run(model, store) {
      model.nowMs += 1000;
      const allIds = [...model.pending.keys(), ...model.evictedPendingIds];
      const confirmationId = allIds[pendingIndex % allIds.length];
      const pending = model.pending.get(confirmationId);
      const op = nextOp(model);

      if (!pending) {
        // Evicted resolved pending rows must fail cleanly without mutating events.
        const beforeEvents = structuredClone(model.events);
        assert.throws(
          () =>
            store.runCalendarWrite({
              updating: false,
              input: {confirmationId},
              conversationId: op.conversationId,
              taskId: op.taskId,
              callId: op.callId,
            }),
          /待确认日程不存在/,
        );
        assert.deepEqual(store.allCalendarEvents(), beforeEvents);
        return;
      }

      const outcome = store.runCalendarWrite({
        updating: Boolean(pending.updateId),
        input: {confirmationId: pending.confirmationId},
        conversationId: op.conversationId,
        taskId: op.taskId,
        callId: op.callId,
      });

      if (pending.result !== undefined) {
        assert.deepEqual(outcome, pending.result);
        assertStoreMatchesModel(model, store);
        return;
      }

      if (!pending.authorized) {
        assert.equal(outcome.status, 'needs_confirmation');
        assert.equal(outcome.confirmationId, pending.confirmationId);
        assert.deepEqual(outcome.conflicts, pending.conflicts);
        assertStoreMatchesModel(model, store);
        return;
      }

      if (pending.updateId) {
        const current = model.events.find(e => e.id === pending.updateId);
        if (!current) {
          const expected: CalendarResult = {status: 'not_found', eventId: pending.updateId};
          assert.deepEqual(outcome, expected);
          resolveModelPending(model, pending, expected);
          recordCalendarOp(model, {
            opKey: op.opKey,
            conversationId: op.conversationId,
            taskId: op.taskId,
            callId: op.callId,
            kind: 'write',
            updating: true,
            expected,
          });
          assertStoreMatchesModel(model, store);
          return;
        }
        if (!eventEqual(current, pending.original)) {
          assert.equal(outcome.status, 'stale');
          resolveModelPending(model, pending, outcome);
          recordCalendarOp(model, {
            opKey: op.opKey,
            conversationId: op.conversationId,
            taskId: op.taskId,
            callId: op.callId,
            kind: 'write',
            updating: true,
            expected: outcome,
          });
          assertStoreMatchesModel(model, store);
          return;
        }
      }

      const currentConflicts = modelOverlaps(model, pending.event.start, pending.event.end, pending.updateId);
      const hasNewConflict = currentConflicts.some(
        e => !pending.conflicts.some(old => old.id === e.id && old.start === e.start && old.end === e.end),
      );
      if (hasNewConflict) {
        assert.equal(outcome.status, 'needs_confirmation');
        assert.equal(outcome.confirmationId, pending.confirmationId);
        assert.deepEqual(outcome.conflicts, currentConflicts);
        pending.authorized = false;
        pending.conflicts = currentConflicts;
        recordCalendarOp(model, {
          opKey: op.opKey,
          conversationId: op.conversationId,
          taskId: op.taskId,
          callId: op.callId,
          kind: 'write',
          updating: Boolean(pending.updateId),
          expected: outcome,
        });
        assertStoreMatchesModel(model, store);
        return;
      }

      if (pending.updateId) {
        const idx = model.events.findIndex(e => e.id === pending.updateId);
        model.events[idx] = pending.event;
      } else {
        model.events.push(pending.event);
      }
      const expected: CalendarResult = {
        status: pending.updateId ? 'updated' : 'created',
        event: pending.event,
      };
      assert.deepEqual(outcome, expected);
      resolveModelPending(model, pending, expected);
      recordCalendarOp(model, {
        opKey: op.opKey,
        conversationId: op.conversationId,
        taskId: op.taskId,
        callId: op.callId,
        kind: 'write',
        updating: Boolean(pending.updateId),
        expected,
      });
      assertStoreMatchesModel(model, store);
    },
    toString: () => `ConfirmPending(#${pendingIndex})`,
  };
}

function replayCalendarOpCommand(opIndex: number): StoreCommand {
  return {
    check: model => model.calendarOpOrder.length > 0,
    run(model, store) {
      const key = model.calendarOpOrder[opIndex % model.calendarOpOrder.length];
      const op = model.calendarOps.get(key)!;
      const beforeEvents = structuredClone(model.events);

      const outcome = op.kind === 'delete'
        ? store.deleteCalendarEvent({
            eventId: 'ignored-on-replay',
            conversationId: op.conversationId,
            taskId: op.taskId,
            callId: op.callId,
          })
        : store.runCalendarWrite({
            updating: op.updating,
            // Intentionally different payload: idempotency key must short-circuit before processing input.
            input: {title: 'SHOULD_NOT_APPLY', start: slotIso(0), end: slotIso(1)},
            conversationId: op.conversationId,
            taskId: op.taskId,
            callId: op.callId,
          });

      assert.deepEqual(outcome, op.expected);
      assert.deepEqual(store.allCalendarEvents(), beforeEvents);
    },
    toString: () => `ReplayCalendarOp(#${opIndex})`,
  };
}

function promptDedupCommand(convId: number, reqSlot: number, body: string, rollback: boolean): StoreCommand {
  const reqId = `req-${reqSlot}`;
  return {
    check: () => true,
    run(model, store) {
      model.nowMs += 1000;
      const key = `${convId}:${reqId}`;
      const existingBody = model.requestDedup.get(key);
      const res = store.beginPromptRequest(convId, reqId, body);

      if (existingBody !== undefined) {
        assert.equal(res.status, existingBody === body ? 'existing' : 'conflict');
      } else {
        assert.equal(res.status, 'inserted');
        assert.equal(res.authorizedChanged, false);
        if (rollback) {
          store.rollbackPromptRequest(convId, reqId);
          removeRequestDedup(model, key);
        } else {
          recordRequestDedup(model, key, body);
        }
      }
      assertStoreMatchesModel(model, store);
    },
    toString: () => `PromptDedup(c${convId}, ${reqId}, ${JSON.stringify(body)}, rollback=${rollback})`,
  };
}

function saveNoteCommand(text: string, reuseRecentOpKey: boolean, opIdx: number): StoreCommand {
  return {
    check: () => true,
    run(model, store) {
      model.nowMs += 1000;
      const noteId = 'default';
      const existingNote = model.notes.get(noteId);
      const opKey = reuseRecentOpKey && model.noteOpOrder.length > 0
        ? model.noteOpOrder[opIdx % model.noteOpOrder.length]
        : `note-op-${model.opSeq++}`;

      const res = store.saveNote(text, opKey, noteId);
      const alreadySeen = model.noteOpSet.has(opKey) || existingNote?.lastOpKey === opKey;
      if (alreadySeen) {
        assert.deepEqual(res, {changed: false, text: existingNote?.content ?? ''});
      } else {
        assert.deepEqual(res, {changed: true, text});
        model.notes.set(noteId, {content: text, lastOpKey: opKey});
        model.noteOpOrder.push(opKey);
        model.noteOpSet.add(opKey);
        while (model.noteOpOrder.length > WINDOW_SIZE) {
          const evicted = model.noteOpOrder.shift()!;
          model.noteOpSet.delete(evicted);
        }
      }
      assert.equal(store.getNote(noteId), model.notes.get(noteId)?.content ?? '');
    },
    toString: () => `SaveNote(${JSON.stringify(text)}, reuse=${reuseRecentOpKey})`,
  };
}

describe('personal-store stateful model-based property tests', () => {
  test('random sequences of create/update/delete/confirm/replay/dedup/note match reference model', () => {
    const titleArb = fc.constantFrom('评审', '航班', '站会', '牙医', '复盘');
    const slotArb = fc.integer({min: 0, max: 8});
    const durArb = fc.integer({min: 1, max: 3});

    const commandArb = fc.commands(
      [
        fc.tuple(titleArb, slotArb, durArb).map(([t, s, d]) => createEventCommand(t, s, d)),
        fc
          .tuple(
            fc.nat(10),
            fc.boolean(),
            fc.option(titleArb, {nil: undefined}),
            fc.option(slotArb, {nil: undefined}),
            durArb,
          )
          .map(([idx, missing, title, start, dur]) => updateEventCommand(idx, missing, title, start, dur)),
        fc.tuple(fc.nat(10), fc.boolean()).map(([idx, missing]) => deleteEventCommand(idx, missing)),
        fc.tuple(fc.nat(10), fc.boolean()).map(([idx, rollback]) => authorizePendingCommand(idx, rollback)),
        fc.nat(10).map(idx => confirmPendingCommand(idx)),
        fc.nat(10).map(idx => replayCalendarOpCommand(idx)),
        fc
          .tuple(fc.constantFrom(1, 2), fc.integer({min: 0, max: 5}), fc.constantFrom('hello', 'world', '查日程'), fc.boolean())
          .map(([c, r, body, rb]) => promptDedupCommand(c, r, body, rb)),
        fc.tuple(fc.constantFrom('A', 'B', '很长一条笔记'), fc.boolean(), fc.nat(10)).map(([txt, reuse, idx]) =>
          saveNoteCommand(txt, reuse, idx),
        ),
      ],
      {maxCommands: 45},
    );

    fc.assert(
      fc.property(commandArb, commands => {
        const model = createModel();
        const store = openPersonalStore(':memory:', {
          now: () => model.nowMs,
          requestDedupWindow: WINDOW_SIZE,
          operationHistoryWindow: WINDOW_SIZE,
          pendingResolvedWindow: WINDOW_SIZE,
        });
        try {
          fc.modelRun(() => ({model, real: store}), commands);
        } finally {
          store.close();
        }
      }),
      pbtParams({numRuns: 45, seedOffset: 100, stateful: true}),
    );
  });

  test('inRange matches PersonalStore.listCalendarEvents differentially and excludes touching boundaries', () => {
    const eventSpecArb = fc.array(
      fc.record({
        title: fc.constantFrom('甲', '乙', '丙', '丁'),
        startSlot: fc.integer({min: 0, max: 14}),
        durationSlots: fc.integer({min: 1, max: 4}),
      }),
      {minLength: 0, maxLength: 10},
    );
    const queryArb = fc
      .tuple(fc.integer({min: 0, max: 16}), fc.integer({min: 1, max: 6}))
      .map(([startSlot, dur]) => [slotIso(startSlot), slotIso(startSlot + dur)] as const);

    fc.assert(
      fc.property(eventSpecArb, queryArb, (specs, [qStart, qEnd]) => {
        let nowMs = BASE_MS;
        const store = openPersonalStore(':memory:', {now: () => (nowMs += 1000)});
        try {
          let seq = 1;
          for (const spec of specs) {
            const start = slotIso(spec.startSlot);
            const end = slotIso(spec.startSlot + spec.durationSlots);
            const res = store.runCalendarWrite({
              updating: false,
              input: {title: spec.title, start, end, timeZone: DEFAULT_TIME_ZONE},
              conversationId: 1,
              taskId: seq,
              callId: `c-${seq++}`,
            });
            if (res.status === 'needs_confirmation') {
              store.beginPromptRequest(1, `r-${seq}`, `确认重叠 ${res.confirmationId}`);
              const confirmed = store.runCalendarWrite({
                updating: false,
                input: {confirmationId: res.confirmationId},
                conversationId: 1,
                taskId: seq,
                callId: `c-${seq++}`,
              });
              assert.equal(confirmed.status, 'created');
            }
          }

          const all = store.allCalendarEvents();
          const fromStore = store.listCalendarEvents(qStart, qEnd);
          const fromInRange = inRange(all, qStart, qEnd);
          assert.deepEqual(fromStore, fromInRange);

          // Verify half-open boundary contract: touching endpoints never appear.
          const qStartMs = instant(qStart);
          const qEndMs = instant(qEnd);
          for (const event of fromStore) {
            assert.ok(instant(event.start) < qEndMs);
            assert.ok(instant(event.end) > qStartMs);
          }
          for (const event of all) {
            if (instant(event.end) === qStartMs || instant(event.start) === qEndMs) {
              assert.ok(!fromStore.some(found => found.id === event.id), 'Touching event must not overlap query range');
            }
          }
        } finally {
          store.close();
        }
      }),
      pbtParams({numRuns: 60, seedOffset: 101, stateful: true}),
    );
  });
});
