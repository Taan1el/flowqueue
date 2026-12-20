import { DatabaseSync } from 'node:sqlite';

/** Version of the schema this build writes. It is stored in the database as PRAGMA user_version. */
export const SCHEMA_VERSION = 2;

/** Version 1: the tables, plus the lease columns that databases from before worker leases lack. */
function migrateToV1(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS queues (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      concurrency INTEGER NOT NULL DEFAULT 5,
      max_retries INTEGER NOT NULL DEFAULT 3,
      backoff_base_sec INTEGER NOT NULL DEFAULT 2,
      is_paused INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      queue_id TEXT NOT NULL,
      name TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 2,
      status TEXT NOT NULL DEFAULT 'queued',
      payload TEXT NOT NULL,
      result TEXT,
      error TEXT,
      idempotency_key TEXT UNIQUE,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 3,
      run_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      locked_by TEXT,
      locked_until TEXT,
      FOREIGN KEY (queue_id) REFERENCES queues(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_polling 
      ON jobs(queue_id, status, run_at, priority);

    CREATE INDEX IF NOT EXISTS idx_jobs_status 
      ON jobs(status);

    CREATE INDEX IF NOT EXISTS idx_jobs_created_at 
      ON jobs(created_at DESC);

    CREATE TABLE IF NOT EXISTS job_attempts (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      attempt_number INTEGER NOT NULL,
      status TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER,
      error TEXT,
      FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_job_attempts_job 
      ON job_attempts(job_id, attempt_number);

    CREATE TABLE IF NOT EXISTS webhook_subscriptions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      events TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL,
      event TEXT NOT NULL,
      payload TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      signature TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      delivered_at TEXT NOT NULL,
      response_body TEXT,
      FOREIGN KEY (subscription_id) REFERENCES webhook_subscriptions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_sub 
      ON webhook_deliveries(subscription_id, delivered_at DESC);
  `);

  const columns = jobColumns(db);
  if (!columns.includes('locked_by')) db.exec('ALTER TABLE jobs ADD COLUMN locked_by TEXT;');
  if (!columns.includes('locked_until')) db.exec('ALTER TABLE jobs ADD COLUMN locked_until TEXT;');
}

/** Version 2: jobs keep a hash of the request that used an Idempotency-Key header. */
function migrateToV2(db: DatabaseSync): void {
  if (!jobColumns(db).includes('idempotency_fingerprint')) {
    db.exec('ALTER TABLE jobs ADD COLUMN idempotency_fingerprint TEXT;');
  }
}

function jobColumns(db: DatabaseSync): string[] {
  return (db.prepare('PRAGMA table_info(jobs);').all() as { name: string }[]).map((c) => c.name);
}

const MIGRATIONS: { version: number; up: (db: DatabaseSync) => void }[] = [
  { version: 1, up: migrateToV1 },
  { version: 2, up: migrateToV2 },
];

export function schemaVersion(db: DatabaseSync): number {
  return Number((db.prepare('PRAGMA user_version;').get() as { user_version: number }).user_version);
}

/**
 * Brings the database to SCHEMA_VERSION. Each step runs once, in order, in its own transaction,
 * and records its version only when it succeeded. A database with no recorded version (made
 * before versioning) starts at 0; every step is written so it is safe on such a database.
 */
export function initializeSchema(db: DatabaseSync): void {
  const current = schemaVersion(db);
  if (current > SCHEMA_VERSION) {
    throw new Error(`The database is at schema version ${current}, newer than this build supports (${SCHEMA_VERSION}). Run a newer FlowQueue.`);
  }
  for (const step of MIGRATIONS) {
    if (step.version <= current) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      step.up(db);
      // PRAGMA cannot take a bound value; the version is one of our own integers.
      db.exec(`PRAGMA user_version = ${Math.trunc(step.version)};`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}
