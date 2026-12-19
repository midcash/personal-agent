import {openLocalCalendar, type LocalCalendar} from './local-calendar.ts';
import type {PlanningCalendar} from '../core/ports.ts';
import type {Fault} from '../core/console-contracts.ts';

// Diagnostics read the underlying SQLite calendar. Only the agent planning port experiences injected faults.
export function consoleCalendar(dbPath: string, now?: () => number) {
  const actual: LocalCalendar = openLocalCalendar(dbPath, {now});
  const base = actual.asPlanningPort();
  let fault: Fault = 'none';
  let blockNextRead = false;
  const port: PlanningCalendar = {
    studyCalendarId: base.studyCalendarId,
    listPrimaryBusy: w => base.listPrimaryBusy(w),
    async listStudyEvents(w) {
      if (blockNextRead) {
        blockNextRead = false;
        throw new Error('Simulated read failure');
      }
      return base.listStudyEvents(w);
    },
    async createStudyEvent(data) {
      const armed = fault;
      fault = 'none';
      if (armed === 'reject') return {rejected: true};
      const event = await base.createStudyEvent(data);
      if (armed === 'lost-read') blockNextRead = true;
      if (armed === 'lost' || armed === 'lost-read') throw new Error('Simulated lost receipt');
      return event;
    },
  };
  return {
    actual,
    port,
    arm(value: Fault) {
      fault = value;
    },
    get fault() {
      return fault;
    },
    close() {
      actual.close();
    },
  };
}
