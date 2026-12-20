import type {Storage} from '@earendil-works/pi-durable';

export interface CalendarTimeWindow {
  readonly startIso: string;
  readonly endIso: string;
}

/** Opens the Harness session storage. Tests inject failing adapters to check cleanup. */
export interface DurableRuntimeAdapter {
  openStorage(): Promise<Storage>;
  /** Release adapter resources. The Harness owns the opened Storage. */
  close(): Promise<void>;
}
