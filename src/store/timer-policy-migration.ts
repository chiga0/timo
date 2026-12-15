export const timerPolicyMigration = {
  id: "timer-missed-run-policy",
  sql: `
    ALTER TABLE timers ADD COLUMN missed_run_strategy TEXT NOT NULL DEFAULT 'always';
    ALTER TABLE timers ADD COLUMN grace_minutes INTEGER;
    ALTER TABLE timers ADD COLUMN last_skipped_at TEXT;
  `,
};
