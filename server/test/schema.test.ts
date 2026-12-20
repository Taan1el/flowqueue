import { describe, it, expect, afterAll } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { initializeSchema, schemaVersion, SCHEMA_VERSION } from '../src/db/schema.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowqueue-schema-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const pragma = (db: DatabaseSync, name: string) => Object.values(db.prepare(`PRAGMA ${name};`).get() as Record<string, unknown>)[0];

describe('SQLite connection settings', () => {
  it('sets WAL, synchronous NORMAL, a busy timeout and foreign keys on a file database', () => {
    const db = createDatabase(path.join(dir, 'pragmas.db'));
    expect(pragma(db, 'journal_mode')).toBe('wal');
    expect(pragma(db, 'synchronous')).toBe(1); // NORMAL
    expect(pragma(db, 'busy_timeout')).toBe(5000);
    expect(pragma(db, 'foreign_keys')).toBe(1);
    db.close();
  });

  it('refuses a job for a queue that does not exist', () => {
    const db = createDatabase(':memory:');
    initializeSchema(db);
    expect(() =>
      db
        .prepare(`INSERT INTO jobs (id, queue_id, name, payload, run_at, created_at, updated_at) VALUES ('j', 'no-such-queue', 'n', '{}', 'x', 'x', 'x');`)
        .run()
    ).toThrow(/FOREIGN KEY/);
    db.close();
  });
});

describe('Schema versions', () => {
  const oldJobsTable = `CREATE TABLE jobs (id TEXT PRIMARY KEY, queue_id TEXT NOT NULL, name TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 2,
    status TEXT NOT NULL DEFAULT 'queued', payload TEXT NOT NULL, result TEXT, error TEXT, idempotency_key TEXT UNIQUE, attempts INTEGER NOT NULL DEFAULT 0,
    max_retries INTEGER NOT NULL DEFAULT 3, run_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`;
  const queuesTable = `CREATE TABLE queues (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, concurrency INTEGER NOT NULL DEFAULT 5, max_retries INTEGER NOT NULL DEFAULT 3,
    backoff_base_sec INTEGER NOT NULL DEFAULT 2, is_paused INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);`;

  const seedOld = (db: DatabaseSync) => {
    db.exec(queuesTable);
    db.exec(oldJobsTable);
    db.exec(`INSERT INTO queues (id, name, created_at) VALUES ('q1', 'old-queue', 'then');`);
    db.exec(`INSERT INTO jobs (id, queue_id, name, payload, run_at, created_at, updated_at) VALUES ('j1', 'q1', 'keep_me', '{"a":1}', 'then', 'then', 'then');`);
  };

  it('upgrades a database that predates versioning and keeps its rows', () => {
    const db = new DatabaseSync(':memory:');
    seedOld(db);
    expect(schemaVersion(db)).toBe(0);
    initializeSchema(db);
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
    const columns = (db.prepare('PRAGMA table_info(jobs);').all() as { name: string }[]).map((c) => c.name);
    expect(columns).toEqual(expect.arrayContaining(['locked_by', 'locked_until', 'idempotency_fingerprint']));
    expect(db.prepare("SELECT name FROM jobs WHERE id = 'j1'").get()).toEqual({ name: 'keep_me' });
    db.close();
  });

  it('upgrades a database left at version 1', () => {
    const db = new DatabaseSync(':memory:');
    seedOld(db);
    db.exec('ALTER TABLE jobs ADD COLUMN locked_by TEXT; ALTER TABLE jobs ADD COLUMN locked_until TEXT; PRAGMA user_version = 1;');
    initializeSchema(db);
    expect(schemaVersion(db)).toBe(2);
    expect((db.prepare('PRAGMA table_info(jobs);').all() as { name: string }[]).some((c) => c.name === 'idempotency_fingerprint')).toBe(true);
    db.close();
  });

  it('runs each step once: a second start changes nothing', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    db.exec(`INSERT INTO queues (id, name, created_at) VALUES ('q', 'qq', 't');`);
    initializeSchema(db);
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT COUNT(*) AS n FROM queues').get()).toEqual({ n: 1 });
    db.close();
  });

  it('rolls a failed step back and leaves the version where it was', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(queuesTable);
    // A table named jobs that is a view makes the first step fail halfway.
    db.exec('CREATE VIEW jobs AS SELECT 1 AS id;');
    expect(() => initializeSchema(db)).toThrow();
    expect(schemaVersion(db)).toBe(0);
    db.close();
  });

  it('refuses a database written by a newer build', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1};`);
    expect(() => initializeSchema(db)).toThrow(/newer than this build/);
    db.close();
  });
});
