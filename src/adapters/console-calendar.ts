import {openLocalCalendar, type LocalCalendar} from './local-calendar.ts';
import {CalendarDomainError, type AgentCalendarPorts} from '../core/calendar.ts';
import type {Fault} from '../core/console-contracts.ts';

// Only agent commits and receipt reads experience injected faults.
export function consoleCalendar(dbPath: string, now?: () => number) {
  const actual: LocalCalendar = openLocalCalendar(dbPath, {now});
  const base = actual.asAgentPorts();
  let fault: Fault = 'none';
  let blockNextRead = false;
  const ports: AgentCalendarPorts = {
    reader: base.reader,
    committer: {
      applyBatch(data) {
        const armed = fault;
        fault = 'none';
        if (armed === 'reject') throw new CalendarDomainError('rejected', '日历拒绝写入');
        const events = base.committer.applyBatch(data);
        if (armed === 'lost-read') blockNextRead = true;
        if (armed === 'lost' || armed === 'lost-read') throw new Error('Simulated lost receipt');
        return events;
      },
    },
    reconciler: {
      readBatch(input) {
        if (blockNextRead) {
          blockNextRead = false;
          throw new Error('Simulated read failure');
        }
        return base.reconciler.readBatch(input);
      },
    },
  };
  return {
    actual,
    ports,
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
