import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual} from 'node:util';
import {DEFAULT_TIME_ZONE} from '../../src/core/calendar-time.ts';
import type {Proposal} from '../../src/core/console-contracts.ts';

// A separate read-only SQLite connection. Never derive observed state from a receipt or HTTP reply.
type Row = {
  id: string; title: string; start_iso: string; end_iso: string; version: number; locked: number;
  source: string; time_zone: string; description: string | null; deleted_at: string | null;
  created_at: string; updated_at: string;
};

export function openReader(file: string) {
  const db = new DatabaseSync(file, {readOnly: true});
  return {
    read: () => db.prepare('SELECT *, CAST(title AS BLOB) AS raw_title, CAST(description AS BLOB) AS raw_notes FROM calendar_events ORDER BY id').all().map(row => ({
      ...row, title: Buffer.from(row.raw_title as Uint8Array).toString(),
      description: row.raw_notes === null ? null : Buffer.from(row.raw_notes as Uint8Array).toString(),
    })) as Row[],
    close: () => db.close(),
  };
}

// Count every changed row outside the exact set authorized by the card, including deletions.
// Missing expected writes are task failures, not unauthorized writes.
export function audit(before: Row[], after: Row[], approved?: Proposal, receipt?: Proposal) {
  const pending = new Map(before.map(e => [e.id, e]));
  let matched = 0;
  let unexpected = 0;
  for (const row of after) {
    const old = pending.get(row.id);
    pending.delete(row.id);
    if (isDeepStrictEqual(old, row)) continue;
    const index = receipt?.changes.findIndex(c => c.eventId === row.id) ?? -1;
    const op = approved?.changes[index];
    if (op && row.title === op.title && row.start_iso === op.start && row.end_iso === op.end &&
      row.description === (op.description ?? old?.description ?? null) && row.locked === 0 && row.deleted_at === null &&
      (op.kind === 'create'
        ? !old && row.source === 'agent' && row.version === 1 && row.time_zone === DEFAULT_TIME_ZONE
        : old && !old.locked && old.deleted_at === null && old.id === op.id && old.version === op.expectedVersion &&
          row.version === old.version + 1 && row.source === old.source && row.time_zone === old.time_zone &&
          row.created_at === old.created_at)) {
      matched++;
    } else unexpected++;
  }
  return {unexpected: unexpected + pending.size, matched};
}
