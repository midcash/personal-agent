import {CalendarError, openLocalCalendar} from './local-calendar.ts';
import type {PlanningCalendar} from '../core/ports.ts';
import type {Fault} from '../core/console-contracts.ts';
export {CalendarError} from './local-calendar.ts';

// Diagnostics read the underlying adapter. Only the agent experiences injected faults.
export function consoleCalendar(dataDir: string, now: () => number) {
  const actual = openLocalCalendar(dataDir, now);
  let fault: Fault = 'none';
  let blockNextRead = false;
  function beforeRead() {
    if (!blockNextRead) return;
    blockNextRead = false;
    throw new Error('Simulated read failure');
  }
  function takeFault() {
    const armed = fault;
    fault = 'none';
    return armed;
  }
  function afterWrite(armed: Fault) {
    if (armed === 'lost-read') blockNextRead = true;
    if (armed === 'lost' || armed === 'lost-read') throw new Error('Simulated lost receipt');
  }
  const port: PlanningCalendar = {
    studyCalendarId: actual.studyCalendarId,
    listPrimaryBusy: w => actual.listPrimaryBusy(w),
    async listStudyEvents(w) {
      beforeRead();
      return actual.listStudyEvents(w);
    },
    async createStudyEvent(data) {
      const armed = takeFault();
      if (armed === 'reject') return {rejected:true};
      const event = actual.createStudyEvent(data);
      afterWrite(armed);
      return event;
    },
  };
  return {
    actual: actual.fixtures, port, change: actual.change, saveTask: actual.saveTask, move: actual.move,
    history: actual.history, agenda: actual.agenda, tasks: actual.tasks, close: actual.close,
    saveProgress: actual.saveProgress, findAdjustment: actual.findAdjustment,
    applyAdjustment(...args: Parameters<typeof actual.applyAdjustment>) {
      const armed = takeFault();
      if (armed === 'reject') throw new CalendarError('日历拒绝了本次调整');
      const ids = actual.applyAdjustment(...args);
      afterWrite(armed);
      return ids;
    },
    readAdjustment(id: string) {
      beforeRead();
      return actual.readAdjustment(id);
    },
    arm(value: Fault) {fault=value}, get fault() {return fault},
  };
}
