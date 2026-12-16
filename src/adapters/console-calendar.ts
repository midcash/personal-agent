import {MockFeishuCalendarAdapter} from './mocks.ts';
import type {PlanningCalendar} from '../core/ports.ts';
import type {Fault} from '../core/console-contracts.ts';

// Diagnostics read the underlying adapter. Only the agent experiences injected faults.
export function consoleCalendar() {
  const actual = new MockFeishuCalendarAdapter();
  let fault: Fault = 'none';
  let blockNextRead = false;
  const port: PlanningCalendar = {
    studyCalendarId: actual.studyCalendarId,
    listPrimaryBusy: w => actual.listPrimaryBusy(w),
    async listStudyEvents(w) {
      if (blockNextRead) {
        blockNextRead = false;
        throw new Error('Simulated read failure');
      }
      return actual.listStudyEvents(w);
    },
    async createStudyEvent(data) {
      const armed = fault;
      fault = 'none';
      if (armed === 'reject') return {rejected:true};
      const event = await actual.createStudyEvent(data);
      if (armed === 'lost-read') blockNextRead = true;
      if (armed === 'lost' || armed === 'lost-read') throw new Error('Simulated lost receipt');
      return event;
    },
  };
  return {actual, port, arm(value: Fault) {fault=value}, get fault() {return fault}};
}
