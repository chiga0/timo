import { timerPolicyMigration } from "./timer-policy-migration.js";
import { DatabaseSync } from "node:sqlite";
import type { Database } from "./database.js";

/** Each migration is applied once, in order, recorded in `schema_migrations`. */
const MIGRATIONS: ReadonlyArray<{ id: string; sql: string; run?: (raw: DatabaseSync) => void }> = [
  {
    id: "0001-init",
    sql: `
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE,
        request_digest TEXT NOT NULL,
        status TEXT NOT NULL,
        waiting_reason TEXT,
        input_digest TEXT NOT NULL,
        artifact_path TEXT NOT NULL,
        thread_id TEXT,
        run_id TEXT,
        result_json TEXT,
        failure_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE brief_revisions (
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        version INTEGER NOT NULL,
        request_text TEXT NOT NULL,
        requirements_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, version)
      );

      CREATE TABLE authorization_snapshots (
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        version INTEGER NOT NULL,
        grants_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, version)
      );

      CREATE TABLE executions (
        execution_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        generation INTEGER NOT NULL,
        environment TEXT NOT NULL,
        provider_instance_id TEXT NOT NULL,
        model TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (task_id, generation)
      );

      CREATE TABLE run_references (
        run_reference_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        execution_id TEXT NOT NULL REFERENCES executions(execution_id),
        thread_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        provider_instance_id TEXT,
        run_status TEXT NOT NULL,
        last_observed_at TEXT NOT NULL,
        UNIQUE (thread_id, run_id)
      );

      CREATE TABLE candidates (
        candidate_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        run_id TEXT NOT NULL,
        form TEXT NOT NULL,
        body_json TEXT NOT NULL,
        digest TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE verifications (
        verification_id TEXT PRIMARY KEY,
        candidate_id TEXT NOT NULL REFERENCES candidates(candidate_id),
        brief_version INTEGER NOT NULL,
        verifier_version TEXT NOT NULL,
        result TEXT NOT NULL,
        findings_json TEXT NOT NULL,
        environment TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE operations (
        operation_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        client_request_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        receipt_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (task_id, kind)
      );

      CREATE TABLE attempts (
        attempt_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL REFERENCES operations(operation_id),
        error_kind TEXT,
        receipt_json TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE evidence (
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        name TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (task_id, name)
      );

      CREATE TABLE notifications (
        notification_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        kind TEXT NOT NULL,
        body_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        UNIQUE (task_id, kind)
      );
    `,
  },
  {
    // A task may legitimately enter the same waiting kind more than once (e.g.
    // auth fails twice). The UNIQUE (task_id, kind) from 0001 silently dropped
    // the second notification. The rule becomes "at most one *undelivered*
    // notification per (task_id, kind, dedupe_key)" via a partial unique index,
    // so delivered history never blocks a new entry.
    id: "0002-notification-dedupe",
    sql: `
      CREATE TABLE notifications_v2 (
        notification_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        kind TEXT NOT NULL,
        body_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        dedupe_key TEXT NOT NULL
      );

      INSERT INTO notifications_v2 (notification_id, task_id, kind, body_json, created_at, delivered_at, dedupe_key)
        SELECT notification_id, task_id, kind, body_json, created_at, delivered_at, kind
        FROM notifications;

      DROP TABLE notifications;
      ALTER TABLE notifications_v2 RENAME TO notifications;

      CREATE UNIQUE INDEX notifications_undelivered_uniq
        ON notifications (task_id, kind, dedupe_key)
        WHERE delivered_at IS NULL;
      CREATE INDEX notifications_task_idx ON notifications (task_id, created_at);
    `,
  },
  {
    // Append-only business fact stream plus the durable job queue. `task_events`
    // is the source of truth a reader replays with `afterSeq`; `outbox_jobs`
    // carries dispatch, reconciliation and (later) 0-Token polling so that a
    // crash or a sleeping laptop resumes from the database, not from memory.
    id: "0003-event-ledger",
    sql: `
      CREATE TABLE task_events (
        seq INTEGER PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (task_id, idempotency_key)
      );
      CREATE INDEX task_events_task_seq ON task_events (task_id, seq);
      CREATE INDEX task_events_type_seq ON task_events (type, seq);

      CREATE TABLE outbox_jobs (
        job_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        run_after TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        lease_until TEXT,
        lease_owner TEXT,
        last_error TEXT,
        payload_json TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (task_id, kind, dedupe_key)
      );
      CREATE INDEX outbox_jobs_claim ON outbox_jobs (status, run_after);
      CREATE INDEX outbox_jobs_task ON outbox_jobs (task_id, kind);
    `,
  },
  {
    // Stopping a task must revoke its execution generation so late callbacks and
    // in-flight runs cannot keep writing results for a task the user ended.
    id: "0004-execution-revocation",
    sql: `
      ALTER TABLE executions ADD COLUMN revoked_at TEXT;
      CREATE INDEX executions_task_gen ON executions (task_id, generation);
    `,
  },
  {
    // Step 2.1: attention-firewall inbox and two-phase change proposals.
    // `inbox_items` is keyed by (task_id, decision_key) so repeated updates for
    // the same decision replace the card instead of appending another one.
    // `proposals` records a pending change; the task is only touched on confirm.
    id: "0005-policy-inbox-proposals",
    sql: `
      CREATE TABLE inbox_items (
        item_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        decision_key TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        options_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (task_id, decision_key)
      );
      CREATE INDEX inbox_items_updated ON inbox_items (updated_at);

      CREATE TABLE proposals (
        proposal_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        status TEXT NOT NULL,
        change_json TEXT NOT NULL,
        expected_brief_version INTEGER NOT NULL,
        expected_grant_version INTEGER NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE INDEX proposals_task ON proposals (task_id, status);

      CREATE TABLE authorization_audit (
        audit_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        action TEXT NOT NULL,
        environment TEXT,
        resource TEXT,
        tier INTEGER NOT NULL,
        approved_by TEXT NOT NULL,
        grant_version INTEGER,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX authorization_audit_task ON authorization_audit (task_id, created_at);
    `,
  },
  {
    // Store the structured action on inbox decision cards so UI approval never
    // guesses the action name by parsing human summary text.
    id: "0006-inbox-action",
    sql: `
      ALTER TABLE inbox_items ADD COLUMN action TEXT;
    `,
  },
  {
    // Step 3.3 & Step 4.2: decouple tasks from hardcoded sse-v1, track multi-repo
    // checkouts, declarative verification plans, stale verification invalidation,
    // and idempotent external operations (MR/CI) with reconciliation timestamps.
    id: "0007-task-pipeline",
    sql: `
      ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'sse_log';
      ALTER TABLE tasks ADD COLUMN executor_id TEXT;
      ALTER TABLE tasks ADD COLUMN repos_json TEXT;
      ALTER TABLE tasks ADD COLUMN verification_plan_json TEXT;
      ALTER TABLE tasks ADD COLUMN max_repair_rounds INTEGER NOT NULL DEFAULT 2;

      ALTER TABLE verifications ADD COLUMN stale INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE verifications ADD COLUMN candidate_digest TEXT;

      ALTER TABLE operations ADD COLUMN operation_key TEXT;
      ALTER TABLE operations ADD COLUMN reconciled_at TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS operations_key_uniq ON operations (operation_key) WHERE operation_key IS NOT NULL;
    `,
  },
  {
    // Task management: allow user-defined title overrides and soft-archiving
    // tasks out of the default active list.
    id: "0008-task-management",
    sql: `
      ALTER TABLE tasks ADD COLUMN title_override TEXT;
      ALTER TABLE tasks ADD COLUMN archived_at TEXT;
      CREATE INDEX IF NOT EXISTS tasks_archived_idx ON tasks (archived_at, created_at DESC);
    `,
  },
  {
    // Main Chat persistence: global user <-> Timo conversation decoupled from
    // background tasks, plus cleanup of non-actionable completed inbox items.
    id: "0009-main-chat",
    sql: `
      CREATE TABLE chat_messages (
        message_id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        task_id TEXT,
        executor_id TEXT,
        model TEXT,
        status TEXT NOT NULL DEFAULT 'done',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_messages_created ON chat_messages (created_at);
      DELETE FROM inbox_items WHERE decision_key = 'delivery_verified';
    `,
  },
  {
    // Persist user-uploaded image/file attachments on Main Chat messages.
    id: "0010-chat-attachments",
    sql: `
      ALTER TABLE chat_messages ADD COLUMN attachments_json TEXT;
    `,
  },
  {
    // Multi-session Main Chat: every message belongs to a session. All legacy
    // rows are adopted by one default session (titled after the first prompt) so
    // an upgrade never drops history. The migration ledger applies this schema
    // change in the same transaction as its backfill.
    id: "0011-chat-sessions",
    sql: `
      CREATE TABLE IF NOT EXISTS chat_sessions (
        session_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_sessions_updated ON chat_sessions (updated_at);
      ALTER TABLE chat_messages ADD COLUMN session_id TEXT;
      CREATE INDEX IF NOT EXISTS chat_messages_session_created ON chat_messages (session_id, created_at);

      INSERT INTO chat_sessions (session_id, title, created_at, updated_at)
        SELECT 'default',
               COALESCE((SELECT substr(trim(content), 1, 30) FROM chat_messages ORDER BY created_at ASC, rowid ASC LIMIT 1), ''),
               COALESCE((SELECT MIN(created_at) FROM chat_messages), datetime('now')),
               COALESCE((SELECT MAX(updated_at) FROM chat_messages), datetime('now'))
        WHERE EXISTS (SELECT 1 FROM chat_messages WHERE session_id IS NULL);

      UPDATE chat_messages SET session_id = 'default' WHERE session_id IS NULL;
    `,
  },
  {
    // Always-on primitives: durable event inbox, follow-up/schedule timers,
    // user-facing message outbox, structured deferred tool calls, and layered memory metadata.
    id: "0012-always-on-primitives",
    sql: `
      CREATE TABLE event_inbox (
        event_id TEXT PRIMARY KEY,
        inbox_key TEXT NOT NULL,
        source TEXT NOT NULL,
        source_event_id TEXT,
        event_type TEXT NOT NULL,
        session_id TEXT,
        task_id TEXT,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        lease_until TEXT,
        lease_owner TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX event_inbox_source_dedupe ON event_inbox (source, source_event_id) WHERE source_event_id IS NOT NULL;
      CREATE INDEX event_inbox_claim ON event_inbox (status, inbox_key, created_at);

      CREATE TABLE timers (
        timer_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        cron_expr TEXT,
        interval_ms INTEGER,
        next_run_at TEXT NOT NULL,
        last_run_at TEXT,
        session_id TEXT,
        task_id TEXT,
        executor_id TEXT,
        model TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        run_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX timers_due ON timers (status, enabled, next_run_at);

      CREATE TABLE message_outbox (
        outbox_id TEXT PRIMARY KEY,
        channel TEXT NOT NULL DEFAULT 'main_chat',
        target_session_id TEXT,
        task_id TEXT,
        category TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'normal',
        dedupe_key TEXT,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        deliver_after TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        last_error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX message_outbox_pending_dedupe ON message_outbox (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'deferred_quiet');
      CREATE INDEX message_outbox_deliver ON message_outbox (status, deliver_after);

      CREATE TABLE deferred_calls (
        call_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        generation INTEGER NOT NULL DEFAULT 1,
        tool_name TEXT NOT NULL,
        action TEXT NOT NULL,
        environment TEXT,
        resource TEXT,
        args_json TEXT NOT NULL,
        caller_run_id TEXT,
        caller_thread_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        resolution_note TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX deferred_calls_task ON deferred_calls (task_id, status, created_at);

      CREATE TABLE memory_meta (
        memory_key TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_by TEXT NOT NULL DEFAULT 'user',
        updated_at TEXT NOT NULL
      );
      CREATE INDEX memory_meta_cat ON memory_meta (category, updated_at DESC);
    `,
  },
  {
    id: "coordinated-reviews",
    sql: `
      CREATE TABLE review_steps (
        parent_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        child_id TEXT PRIMARY KEY REFERENCES tasks(task_id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        request_text TEXT NOT NULL,
        dependencies_json TEXT NOT NULL,
        position INTEGER NOT NULL,
        UNIQUE(parent_id, step_id),
        UNIQUE(parent_id, position)
      );
    `,
  },
  timerPolicyMigration,
  {
    id: "coordinated-delivery-and-location",
    sql: `
      CREATE TABLE IF NOT EXISTS notification_deliveries (
        delivery_id TEXT PRIMARY KEY,
        outbox_id TEXT,
        channel_id TEXT NOT NULL,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        urgency TEXT NOT NULL,
        task_id TEXT,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS notification_deliveries_status ON notification_deliveries (status, updated_at DESC);
    `,
    run: (raw: DatabaseSync) => {
      const hasTable = (name: string) =>
        Boolean(raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name));
      const hasCol = (table: string, col: string) =>
        (raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === col);
      if (hasTable("review_steps")) {
        if (!hasCol("review_steps", "step_kind")) raw.exec("ALTER TABLE review_steps ADD COLUMN step_kind TEXT NOT NULL DEFAULT 'review'");
        if (!hasCol("review_steps", "repos_json")) raw.exec("ALTER TABLE review_steps ADD COLUMN repos_json TEXT");
        if (!hasCol("review_steps", "upstream_digest")) raw.exec("ALTER TABLE review_steps ADD COLUMN upstream_digest TEXT");
      }
      if (hasTable("tasks")) {
        if (!hasCol("tasks", "execution_location")) raw.exec("ALTER TABLE tasks ADD COLUMN execution_location TEXT NOT NULL DEFAULT 'local_only'");
        raw.exec(`
          CREATE TABLE IF NOT EXISTS task_artifacts (
            artifact_id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
            step_id TEXT NOT NULL,
            generation INTEGER NOT NULL,
            kind TEXT NOT NULL,
            digest TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS task_artifacts_task ON task_artifacts (task_id, created_at DESC);
        `);
      }
    },
  },
  {
    id: "main-chat-view",
    sql: `
      CREATE TABLE main_chat_view (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        session_id TEXT NOT NULL REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
        hidden_through INTEGER NOT NULL DEFAULT 0,
        view_version INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO main_chat_view(singleton, session_id)
        SELECT 1, session_id FROM chat_messages WHERE session_id IN (SELECT session_id FROM chat_sessions)
        ORDER BY created_at DESC, rowid DESC LIMIT 1;
    `,
  },
  {
    id: "generic-timer-actions",
    sql: `
      UPDATE event_inbox SET status = 'done', lease_until = NULL, lease_owner = NULL
        WHERE event_type = 'timer_fired' AND status IN ('pending', 'processing', 'dead')
          AND json_valid(payload_json) AND json_extract(payload_json, '$.dailyBriefing') IS NOT NULL;
      UPDATE message_outbox SET status = 'suppressed'
        WHERE status IN ('pending', 'deferred_quiet') AND category = 'timer_report'
          AND dedupe_key LIKE 'event-message:briefing:%';
    `,
    run: (raw: DatabaseSync) => {
      const hasCol = (col: string) =>
        (raw.prepare("PRAGMA table_info(timers)").all() as Array<{ name: string }>).some((c) => c.name === col);
      if (!hasCol("timer_action")) {
        raw.exec("ALTER TABLE timers ADD COLUMN timer_action TEXT CHECK(timer_action IN ('reminder', 'assistant', 'legacy_paused'))");
      }
      // Never reinterpret a retired built-in operation as an instruction to an executor.
      if (hasCol("daily_briefing")) {
        raw.exec("UPDATE timers SET enabled = 0, timer_action = 'legacy_paused' WHERE daily_briefing IS NOT NULL");
        raw.exec("ALTER TABLE timers DROP COLUMN daily_briefing");
      }
      if (hasCol("city")) {
        raw.exec("ALTER TABLE timers DROP COLUMN city");
      }
    },
  },
];

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * Applies every pending migration inside one transaction with foreign keys on.
 * The database runs in WAL with short transactions so a crash leaves a
 * consistent set of tables.
 */
export function migrate(db: Database): MigrationResult {
  const raw: DatabaseSync = db.raw;
  raw.exec("PRAGMA journal_mode = WAL");
  raw.exec("PRAGMA foreign_keys = ON");
  raw.exec("PRAGMA busy_timeout = 5000");
  raw.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);
  const known = new Set(
    raw.prepare("SELECT id FROM schema_migrations").all().map((row) => String((row as { id: unknown }).id)),
  );
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const migration of MIGRATIONS as ReadonlyArray<{ id: string; sql: string; run?: (raw: DatabaseSync) => void }>) {
    if (known.has(migration.id)) {
      skipped.push(migration.id);
      continue;
    }
    raw.exec("BEGIN IMMEDIATE");
    try {
      raw.exec(migration.sql);
      migration.run?.(raw);
      raw.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(migration.id, new Date().toISOString());
      raw.exec("COMMIT");
    } catch (error) {
      raw.exec("ROLLBACK");
      throw error;
    }
    applied.push(migration.id);
  }
  return { applied, skipped };
}
