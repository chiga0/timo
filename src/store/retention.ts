import { existsSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "./database.js";
import { isTerminal, type TaskStatus } from "./tasks.js";

export interface StorageMaintenanceOptions {
  home: string;
  db: Database;
  now?: () => Date;
  /** Days to retain run stream logs for terminal/deleted tasks (default 14). */
  runRetentionDays?: number;
  /** Days to retain terminal event_inbox and message_outbox rows (default 30). */
  alwaysOnRetentionDays?: number;
  /** Max size of service.log before trimming (default 10 MiB). */
  maxServiceLogBytes?: number;
  /** Bytes to keep at the tail of service.log when trimming (default 2 MiB). */
  keepServiceLogBytes?: number;
}

export interface StorageMaintenanceReport {
  removedRunDirs: number;
  trimmedServiceLog: boolean;
  prunedInboxEvents: number;
  prunedOutboxMessages: number;
}

/**
 * Periodic storage hygiene for long-running local Timo instances:
 * - Prunes old `<home>/runs/<taskId>` directories for terminal or deleted tasks;
 * - Caps `<home>/service.log` growth by retaining only the latest tail bytes;
 * - Prunes old settled `event_inbox` and `message_outbox` rows.
 */
export function runStorageMaintenance(options: StorageMaintenanceOptions): StorageMaintenanceReport {
  const now = options.now ?? (() => new Date());
  const nowMs = now().getTime();
  const runRetentionMs = Math.max(1, options.runRetentionDays ?? 14) * 24 * 60 * 60 * 1000;
  const alwaysOnRetentionMs = Math.max(1, options.alwaysOnRetentionDays ?? 30) * 24 * 60 * 60 * 1000;
  const maxLogBytes = options.maxServiceLogBytes ?? 10 * 1024 * 1024;
  const keepLogBytes = Math.min(maxLogBytes, options.keepServiceLogBytes ?? 2 * 1024 * 1024);

  let removedRunDirs = 0;
  const runsDir = join(options.home, "runs");
  if (existsSync(runsDir)) {
    const checkTask = options.db.prepare("SELECT status FROM tasks WHERE task_id = ?");
    let entries: string[] = [];
    try {
      entries = readdirSync(runsDir);
    } catch {
      entries = [];
    }
    for (const taskId of entries) {
      const taskDir = join(runsDir, taskId);
      let st;
      try {
        st = statSync(taskDir);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      const row = checkTask.get(taskId) as { status?: TaskStatus } | undefined;
      if (row?.status && !isTerminal(row.status)) continue;
      const newestMtime = newestMtimeMs(taskDir, st.mtimeMs);
      if (nowMs - newestMtime < runRetentionMs) continue;
      try {
        rmSync(taskDir, { recursive: true, force: true });
        removedRunDirs += 1;
      } catch {
        // best-effort cleanup
      }
    }
  }

  let trimmedServiceLog = false;
  const logPath = join(options.home, "service.log");
  if (existsSync(logPath)) {
    try {
      const st = statSync(logPath);
      if (st.isFile() && st.size > maxLogBytes) {
        const buf = readFileSync(logPath);
        const tail = buf.subarray(Math.max(0, buf.byteLength - keepLogBytes));
        // Align to next newline so we don't leave a half-cut first line.
        const nl = tail.indexOf(0x0a);
        const cleanTail = nl >= 0 && nl + 1 < tail.byteLength ? tail.subarray(nl + 1) : tail;
        writeFileSync(logPath, cleanTail);
        trimmedServiceLog = true;
      }
    } catch {
      // best-effort log rotation
    }
  }

  const cutoffIso = new Date(nowMs - alwaysOnRetentionMs).toISOString();
  const inboxRes = options.db
    .prepare("DELETE FROM event_inbox WHERE status IN ('done', 'dropped') AND updated_at < ?")
    .run(cutoffIso);
  const outboxRes = options.db
    .prepare("DELETE FROM message_outbox WHERE status IN ('sent', 'suppressed', 'failed') AND updated_at < ?")
    .run(cutoffIso);

  return {
    removedRunDirs,
    trimmedServiceLog,
    prunedInboxEvents: Number(inboxRes.changes ?? 0),
    prunedOutboxMessages: Number(outboxRes.changes ?? 0),
  };
}

function newestMtimeMs(dir: string, fallback: number): number {
  let newest = fallback;
  try {
    for (const name of readdirSync(dir)) {
      const st = statSync(join(dir, name));
      if (st.mtimeMs > newest) newest = st.mtimeMs;
    }
  } catch {
    return newest;
  }
  return newest;
}
