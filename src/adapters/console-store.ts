import {join} from 'node:path';
import {openConsoleDatabase} from './sqlite-store.ts';
import type {Decision, Exchange, ModelMode} from '../core/console-contracts.ts';

export type Profile = {id: string; model: ModelMode; scenario?: string; clock: number; updated: string};
type Run = {summary: Exchange; offset: number; count: number; traceId: string};
type Delivery = {eventId: string; input: string | Decision; confirmed?: boolean};

// The index is scoped to one mode. Publishing a session after initialization keeps
// incomplete fixtures invisible. A reset atomically retires just its old index row.
export function openDirectory(root: string) {
  const db = openConsoleDatabase(join(root, 'index.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, profile TEXT NOT NULL)');
  return {
    profiles: () => db.prepare('SELECT profile FROM sessions').all()
      .map(row => JSON.parse(String(row.profile)) as Profile),
    publish(p: Profile, replacing?: string) {
      if (replacing) {
        const result = db.prepare('UPDATE sessions SET id=?,profile=? WHERE id=?')
          .run(p.id, JSON.stringify(p), replacing);
        if (!result.changes) throw new Error('Session already retired');
      } else db.prepare('INSERT INTO sessions VALUES(?,?)').run(p.id, JSON.stringify(p));
    },
    update(p: Profile) {
      db.prepare('UPDATE sessions SET profile=? WHERE id=?').run(JSON.stringify(p), p.id);
    },
    close: () => db.close(),
  };
}

// Keep the visible transcript separate from planning context and diagnostic replay.
export function openJournal(dir: string) {
  const db = openConsoleDatabase(join(dir, 'conversation.sqlite'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS exchanges (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, message TEXT NOT NULL,
      inbound TEXT UNIQUE, delivery TEXT, diagnostics TEXT, visible INTEGER NOT NULL
    );
  `);
  function insert(summary: Exchange, info?: Omit<Run,'summary'>, delivery?: Delivery) {
    const visible = summary.outcome !== 'duplicate';
    return db.prepare(`INSERT INTO exchanges(id,message,inbound,delivery,diagnostics,visible)
      VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
      .run(summary.runId, JSON.stringify(summary), visible ? delivery?.eventId ?? null : null,
        delivery ? JSON.stringify(delivery) : null, info ? JSON.stringify(info) : null, Number(visible)).changes;
  }
  return {
    append(summary: Exchange, info?: Omit<Run,'summary'>, delivery?: Delivery) {
      if (!summary.overlapReply) return insert(summary,info,delivery);
      db.exec('BEGIN IMMEDIATE');
      try {
        const changes=insert(summary,info,delivery);
        if (changes) this.resolve(summary.overlapReply.runId,summary.overlapReply.answer);
        db.exec('COMMIT');
        return changes;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    pendingOverlap() {
      const row=db.prepare(`SELECT id FROM exchanges WHERE visible=1 AND json_extract(message,'$.kind')='overlap'
        AND coalesce(json_extract(message,'$.resolved'),0)=0 ORDER BY seq DESC LIMIT 1`).get();
      return row && String(row.id);
    },
    contains: (id:string) => !!db.prepare('SELECT 1 FROM exchanges WHERE id=?').get(id),
    seen: (eventId: string) => !!db.prepare('SELECT 1 FROM exchanges WHERE inbound=?').get(eventId),
    messages: () => db.prepare('SELECT message FROM exchanges WHERE visible=1 ORDER BY seq').all()
      .map(row => JSON.parse(String(row.message)) as Exchange),
    resolve(id: string, answer: string) {
      const message = db.prepare('SELECT message FROM exchanges WHERE id=?').get(id);
      if (!message) return false;
      const notice = JSON.parse(String(message.message)) as Exchange;
      if (notice.kind !== 'overlap' || notice.resolved) return false;
      db.prepare('UPDATE exchanges SET message=? WHERE id=?')
        .run(JSON.stringify({...notice, resolved:true, text:notice.text+'\n'+answer}), id);
      return true;
    },
    last(confirmed = false): Delivery | undefined {
      const row = db.prepare(`SELECT delivery FROM exchanges WHERE visible=1 AND delivery IS NOT NULL
        AND (?=0 OR json_extract(delivery,'$.confirmed')=1) ORDER BY seq DESC LIMIT 1`).get(Number(confirmed));
      if (row) return JSON.parse(String(row.delivery));
    },
    runIds: () => db.prepare('SELECT id FROM exchanges WHERE diagnostics IS NOT NULL ORDER BY seq').all()
      .map(row => String(row.id)),
    getRun(id:string): Run | undefined {
      const row = db.prepare('SELECT message,diagnostics FROM exchanges WHERE id=? AND diagnostics IS NOT NULL').get(id);
      if (row) return {summary: JSON.parse(String(row.message)), ...JSON.parse(String(row.diagnostics))};
    },
    close: () => db.close(),
  };
}
