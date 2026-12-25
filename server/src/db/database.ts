import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.ts';

type SqlValue = string | number | null | bigint | Buffer | Uint8Array;

export class Db {
  raw: DatabaseSync;
  path: string;
  private depth = 0;

  constructor(dbPath: string) {
    this.path = dbPath;
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.raw = new DatabaseSync(dbPath);
    this.raw.exec('PRAGMA foreign_keys = ON;');
    if (dbPath !== ':memory:') {
      // On removable/external drives, WAL's mmap'ed -shm index can raise SIGBUS (Bus error: 10)
      // if the volume sleeps or briefly disconnects. PERFI_DB_JOURNAL_MODE=DELETE avoids -shm mmap.
      const requested = (process.env.PERFI_DB_JOURNAL_MODE ?? 'WAL').trim().toUpperCase();
      const mode = requested === 'DELETE' || requested === 'TRUNCATE' || requested === 'PERSIST' ? requested : 'WAL';
      this.raw.exec(`PRAGMA journal_mode = ${mode};`);
      this.raw.exec(`PRAGMA synchronous = ${mode === 'WAL' ? 'NORMAL' : 'FULL'};`);
      this.raw.exec('PRAGMA mmap_size = 0;');
    }
    this.raw.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private ensureColumns(table: string, columns: Record<string, string>): void {
    const existing = this.raw.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    const names = new Set(existing.map((c) => c.name));
    for (const [col, ddl] of Object.entries(columns)) {
      if (!names.has(col)) this.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
    }
  }

  private migrate(): void {
    const hasMeta = this.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'");
    const cur = hasMeta ? this.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'") : undefined;
    const version = cur ? Number(cur.value) : 0;
    this.raw.exec('BEGIN IMMEDIATE;');
    try {
      this.raw.exec(SCHEMA_SQL);
      // CREATE TABLE IF NOT EXISTS does not add new columns to pre-existing tables.
      this.ensureColumns('transcript_segments', { original_text: 'TEXT' });
      this.ensureColumns('meeting_series', {
        redhead_title: "TEXT NOT NULL DEFAULT ''",
        issue_dept: "TEXT NOT NULL DEFAULT ''",
        doc_no_prefix: "TEXT NOT NULL DEFAULT ''",
        default_attendees_note: "TEXT NOT NULL DEFAULT ''",
        leader_titles: "TEXT NOT NULL DEFAULT ''",
        series_prompt: "TEXT NOT NULL DEFAULT ''",
        default_template_id: "TEXT NOT NULL DEFAULT ''",
        is_preset: "INTEGER NOT NULL DEFAULT 0",
      });
      this.ensureColumns('meeting_minutes', {
        template_id: "TEXT NOT NULL DEFAULT ''",
        doc_json: "TEXT NOT NULL DEFAULT '{}'",
        review_status: "TEXT NOT NULL DEFAULT 'draft'",
        quality_json: "TEXT NOT NULL DEFAULT '{}'",
        revised_docx: 'BLOB',
        revised_filename: "TEXT NOT NULL DEFAULT ''",
        revised_text: "TEXT NOT NULL DEFAULT ''",
      });
      if (version < SCHEMA_VERSION) {
        this.raw.prepare(
          "INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        ).run(String(SCHEMA_VERSION));
      }
      this.raw.exec('COMMIT;');
    } catch (e) {
      this.raw.exec('ROLLBACK;');
      throw e;
    }
  }

  get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SqlValue[]): { changes: number; lastInsertRowid: number | bigint } {
    const res = this.raw.prepare(sql).run(...params);
    return { changes: Number(res.changes), lastInsertRowid: res.lastInsertRowid };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      const sp = `sp_${this.depth}`;
      this.raw.exec(`SAVEPOINT ${sp};`);
      this.depth += 1;
      try {
        const result = fn();
        this.raw.exec(`RELEASE ${sp};`);
        return result;
      } catch (e) {
        this.raw.exec(`ROLLBACK TO ${sp}; RELEASE ${sp};`);
        throw e;
      } finally {
        this.depth -= 1;
      }
    }
    this.raw.exec('BEGIN IMMEDIATE;');
    this.depth += 1;
    try {
      const result = fn();
      this.raw.exec('COMMIT;');
      return result;
    } catch (e) {
      this.raw.exec('ROLLBACK;');
      throw e;
    } finally {
      this.depth -= 1;
    }
  }

  close(): void {
    this.raw.close();
  }
}

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
