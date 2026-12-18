import {instant} from '../core/calendar-time.ts';
import {planWindow, stillFits, type CalendarSnapshot, type Plan, type Replay, type Slot} from '../core/planning.ts';
import type {PlanningCalendar} from '../core/ports.ts';
import type {CalendarEvent} from '../core/schemas.ts';
import type {ControlPlaneStore} from '../adapters/sqlite-store.ts';

export type WriteContext = {
  store: ControlPlaneStore;
  calendar: PlanningCalendar;
  now: () => number;
  log: (entry: Omit<Replay, 'at' | 'format'>) => void;
};

const times = ({start, end}: {start: string; end: string}) => ({start, end});
export async function snapshot(ctx: WriteContext, deadline: string, version: number): Promise<CalendarSnapshot> {
  const window = planWindow(ctx.now(), deadline);
  const started = performance.now();
  const busy = await ctx.calendar.listPrimaryBusy(window);
  const study = await ctx.calendar.listStudyEvents(window);
  if (study.some(e => e.calendarId !== ctx.calendar.studyCalendarId)) throw new Error('Wrong calendar');
  ctx.log({operation: 'snapshot', version, primary: busy.map(times), study: study.map(times), elapsedMs: performance.now() - started});
  return {busy, study};
}

const marker = (slot: Slot) => 'ChronoMind-' + slot.key;

function match(slot: Slot, events: CalendarEvent[], calendar: string) {
  const candidates = events.filter(e => e.calendarId === calendar &&
    (e.id === slot.eventId || e.description?.includes(marker(slot))));
  if (candidates.length !== 1) return;
  const event = candidates[0];
  if (slot.eventId && slot.eventId !== event.id) return;
  // Local study events always carry a task link. External calendars only expose the marker.
  if (calendar === 'local' && (!('taskId' in event) || event.taskId !== slot.key)) return;
  if (event.title === slot.title && instant(event.start) === instant(slot.start) && instant(event.end) === instant(slot.end)) {
    return event.id;
  }
}

// A lost response is never a negative receipt. A single external read, no retry of the POST.
async function verify(ctx: WriteContext, plan: Plan, slot: Slot) {
  const start = performance.now();
  const events = await ctx.calendar.listStudyEvents({startIso: slot.start, endIso: slot.end});
  const id = match(slot, events, ctx.calendar.studyCalendarId);
  ctx.log({operation: 'readback', version: plan.version, item: plan.slots.indexOf(slot),
    study: events.map(times), outcome: id ? 'verified' : 'unknown', elapsedMs: performance.now() - start});
  if (!id || plan.slots.some(s => s !== slot && s.eventId === id)) return false;
  slot.eventId = id;
  slot.status = 'verified';
  ctx.store.savePlan(plan);
  return true;
}

function stop(ctx: WriteContext, plan: Plan) {
  if (plan.slots.some(s => s.status === 'pending')) plan.status = 'unresolved';
  else if (plan.slots.some(s => s.status === 'verified')) plan.status = 'partial';
  else plan.status = 'failed';
  ctx.store.savePlan(plan);
  ctx.log({operation: 'stop', version: plan.version, outcome: plan.status, slots: outcomes(plan)});
  return plan.status;
}

export function outcomes(plan: Plan) {
  return plan.slots.map(({start, end, status}) => ({start, end, status}));
}

export async function reconcile(ctx: WriteContext, plan: Plan) {
  // Reconcile only, never resume remaining writes on restart.
  for (const slot of plan.slots) {
    if (slot.status === 'pending') {
      try {
        if (!await verify(ctx, plan, slot)) return stop(ctx, plan);
      } catch {
        return stop(ctx, plan);
      }
    }
  }
  if (!plan.slots.every(s => s.status === 'verified')) return stop(ctx, plan);
  plan.status = 'done';
  ctx.store.savePlan(plan);
  ctx.log({operation: 'done', version: plan.version, slots: outcomes(plan)});
  return plan.status;
}

export async function writeApproved(ctx: WriteContext, plan: Plan) {
  // Decline a stale schedule before entering the write phase, even if the calendar is offline.
  const now = ctx.now();
  if (instant(plan.deadline) <= now || instant(plan.slots[0].start) < now) {
    plan.status = 'invalid';
    ctx.store.savePlan(plan);
    ctx.log({operation: 'stop', version: plan.version, outcome: 'expired'});
    return 'expired';
  }
  plan.status = 'writing';
  ctx.store.savePlan(plan);
  for (const [item, slot] of plan.slots.entries()) {
    try {
      if (item > 0 && instant(slot.start) < ctx.now()) return stop(ctx, plan);
      const fresh = await snapshot(ctx, plan.deadline, plan.version);
      const prefs = ctx.store.getHardPreferences();
      const previous = plan.slots.filter(s => s.status === 'verified');
      if (previous.some(s => !match(s, fresh.study, ctx.calendar.studyCalendarId))) return stop(ctx, plan);
      if (JSON.stringify(prefs) !== JSON.stringify(plan.base) || !stillFits(plan, ctx.now(), fresh)) {
        if (previous.length) return stop(ctx, plan);
        plan.status = 'invalid';
        ctx.store.savePlan(plan);
        ctx.log({operation: 'stop', version: plan.version, outcome: 'conflict'});
        return 'conflict';
      }
      // Persist the per-event key and intent before leaving the process.
      slot.status = 'pending';
      ctx.store.savePlan(plan);
      const started = performance.now();
      try {
        const result = await ctx.calendar.createStudyEvent({
          title: slot.title, start: slot.start, end: slot.end, timeZone: plan.preferences.timeZone,
          description: marker(slot), idempotencyKey: slot.key,
          task: {id: slot.key, title: slot.title, goal: plan.goal.goal},
        });
        if ('rejected' in result) slot.status = 'rejected';
        else slot.eventId = result.id;
      } catch {
        // The remote calendar may already contain this event.
      }
      ctx.store.savePlan(plan);
      const outcome = slot.status === 'rejected' ? 'rejected' : slot.eventId ? 'receipt' : 'unknown';
      ctx.log({operation: 'create', version: plan.version, item, outcome,
        elapsedMs: performance.now() - started});
      if (slot.status === 'rejected') return stop(ctx, plan);
      if (!await verify(ctx, plan, slot)) return stop(ctx, plan);
    } catch {
      return stop(ctx, plan);
    }
  }
  return reconcile(ctx, plan);
}
