import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {consoleCalendar} from '../src/adapters/console-calendar.ts';
import {openControlPlaneStore} from '../src/adapters/sqlite-store.ts';
import {createReplanning} from '../src/control-plane/replanning-session.ts';
import {TurnIntentSchema, type TurnInput} from '../src/core/turn-intent.ts';

/** The scripted model reading for the next message. A function sees the per-turn references. */
export type Script = object | ((input: TurnInput) => object) | Error;

/**
 * The replanning session over its real stores, without HTTP or the planning host. The model is scripted:
 * each reading goes through the same schema as a real reply, and every call is recorded.
 */
export function replanningHarness(startMs: number) {
  const dir = mkdtempSync(join(tmpdir(), 'cm-replanning-'));
  const clock = {ms: startMs};
  const now = () => clock.ms;
  const inputs: TurnInput[] = [];
  let next: Script | undefined;
  const interpret = async (input: TurnInput) => {
    inputs.push(input);
    const script = next;
    next = undefined;
    if (script === undefined) throw new Error('No reading scripted for this turn');
    if (script instanceof Error) throw script;
    return TurnIntentSchema.parse(typeof script === 'function' ? script(input) : script);
  };
  const open = () => {
    const store = openControlPlaneStore(join(dir, 'control-plane.sqlite'), {now});
    const calendar = consoleCalendar(dir, now);
    return {store, calendar, session: createReplanning(store, calendar.agent, now, interpret)};
  };
  let parts = open();
  const close = () => {
    parts.calendar.close();
    parts.store.close();
  };
  return {
    clock, inputs,
    get store() { return parts.store; },
    get calendar() { return parts.calendar; },
    get session() { return parts.session; },
    /** Send one chat message with the reading the model would give it. */
    say(text: string, script: Script | undefined, eventId: string) {
      next = script;
      return parts.session.receive(text, eventId);
    },
    /** Closing and reopening the same directory is a service restart. */
    restart() {
      close();
      parts = open();
    },
    dispose() {
      close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
export type ReplanningHarness = ReturnType<typeof replanningHarness>;
