import {openLocalCalendar, type LocalCalendar} from './local-calendar.ts';
import {CalendarDomainError, type AgentCalendarPort} from '../core/calendar.ts';
import type {Fault} from '../core/console-contracts.ts';

// Diagnostics read the underlying SQLite calendar. Only the agent planning port experiences injected faults.
export function consoleCalendar(dbPath: string, now?: () => number) {
  const actual: LocalCalendar = openLocalCalendar(dbPath, {now});
  const base = actual.asAgentPort();
  let fault: Fault = 'none';
  let blockNextRead = false;
  const port: AgentCalendarPort = {
    ...base,
    readBatch(input) {
      if (blockNextRead) {
        blockNextRead = false;
        throw new Error('Simulated read failure');
      }
      return base.readBatch(input);
    },
    applyBatch(data) {
      const armed = fault;
      fault = 'none';
      if (armed === 'reject') throw new CalendarDomainError('rejected', '日历拒绝写入');
      const events = base.applyBatch(data);
      if (armed === 'lost-read') blockNextRead = true;
      if (armed === 'lost' || armed === 'lost-read') throw new Error('Simulated lost receipt');
      return events;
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
