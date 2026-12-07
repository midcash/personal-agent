import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, test} from 'node:test';
import {
  renderSchemaDoc,
  SCHEMA_DOC_HEADER,
  SCHEMA_DOC_REL,
  SCHEMA_SOURCE_REL,
  WINDOW_CONSTANTS,
  writeSchemaDoc,
} from '../scripts/generate-schema-doc.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

describe('generate-schema-doc', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-doc-'));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, {recursive: true, force: true});
  });

  function write(rel: string, content: string): void {
    const target = path.join(tempRoot, rel);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, content, 'utf8');
  }

  test('renders deterministic LF schema doc matching committed docs/generated/db-schema.md', () => {
    const first = renderSchemaDoc(REPO_ROOT);
    const second = renderSchemaDoc(REPO_ROOT);
    assert.equal(first, second);
    assert.ok(first.startsWith(SCHEMA_DOC_HEADER + '\n'));
    assert.ok(!first.includes('\r\n'), 'rendered doc must use LF line endings');

    for (const {name} of WINDOW_CONSTANTS) {
      assert.ok(first.includes(`\`${name}\``), `missing constant ${name}`);
    }
    for (const table of [
      'schema_meta',
      'calendar_events',
      'calendar_pending',
      'calendar_operations',
      'notes',
      'note_operations',
      'request_dedup',
    ]) {
      assert.ok(first.includes(`\`${table}\``), `missing table ${table}`);
    }
    for (const index of [
      'idx_calendar_events_range',
      'idx_calendar_pending_open',
      'idx_calendar_operations_conv',
      'idx_request_dedup_seq',
    ]) {
      assert.ok(first.includes(`\`${index}\``), `missing index ${index}`);
    }
    assert.ok(first.includes('```sql\nCREATE TABLE IF NOT EXISTS schema_meta'));

    const onDisk = fs.readFileSync(path.join(REPO_ROOT, SCHEMA_DOC_REL), 'utf8');
    assert.equal(onDisk, first);
  });

  test('writeSchemaDoc introspects SQLite schema via node:sqlite and normalizes CRLF to LF', () => {
    const syntheticSource = [
      'export const REQUEST_DEDUP_WINDOW = 123;',
      'export const OPERATION_HISTORY_WINDOW = 456;',
      'export const PENDING_RESOLVED_WINDOW = 789;',
      'export const STATE_PENDING_RESOLVED_LIMIT = 12;',
      'export const STATE_OPERATIONS_LIMIT = 34;',
      'const SCHEMA_SQL = `',
      'CREATE TABLE IF NOT EXISTS sample_items (',
      '  id TEXT PRIMARY KEY,',
      '  qty INTEGER NOT NULL,',
      '  CHECK (qty > 0)',
      ');',
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_sample_qty ON sample_items (qty) WHERE qty > 1;',
      '`;',
    ].join('\r\n');
    write(SCHEMA_SOURCE_REL, syntheticSource);

    const writtenPath = writeSchemaDoc(tempRoot);
    assert.equal(writtenPath, path.join(tempRoot, SCHEMA_DOC_REL));

    const content = fs.readFileSync(writtenPath, 'utf8');
    assert.ok(!content.includes('\r\n'));
    assert.ok(content.includes('| `REQUEST_DEDUP_WINDOW` | 123 |'));
    assert.ok(content.includes('| `STATE_OPERATIONS_LIMIT` | 34 |'));
    assert.ok(content.includes('| `sample_items` | `id`, `qty` | `CHECK (qty > 0)` |'));
    assert.ok(content.includes('| `idx_sample_qty` (UNIQUE) | `sample_items` | `qty` | `qty > 1` |'));
  });

  test('throws explicit error when SCHEMA_SQL, window constant, or SQLite syntax is invalid', () => {
    write(SCHEMA_SOURCE_REL, 'export const REQUEST_DEDUP_WINDOW = 1;\n');
    assert.throws(() => renderSchemaDoc(tempRoot), /SCHEMA_SQL/);

    write(
      SCHEMA_SOURCE_REL,
      'export const REQUEST_DEDUP_WINDOW = 1;\nconst SCHEMA_SQL = `CREATE TABLE t (id TEXT);`;\n',
    );
    assert.throws(() => renderSchemaDoc(tempRoot), /OPERATION_HISTORY_WINDOW/);

    write(
      SCHEMA_SOURCE_REL,
      [
        'export const REQUEST_DEDUP_WINDOW = 1;',
        'export const OPERATION_HISTORY_WINDOW = 2;',
        'export const PENDING_RESOLVED_WINDOW = 3;',
        'export const STATE_PENDING_RESOLVED_LIMIT = 4;',
        'export const STATE_OPERATIONS_LIMIT = 5;',
        'const SCHEMA_SQL = `CREATE TABLE broken_sql (id TEXT NOT NULL`;',
      ].join('\n'),
    );
    assert.throws(() => renderSchemaDoc(tempRoot), /syntax error|incomplete/i);
  });
});
