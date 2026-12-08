import type { Database } from "../store/database.js";
import type { TaskStore } from "../store/tasks.js";
import type { MemoryStore } from "./store.js";
import { toIso } from "../util.js";

export interface DreamReport {
  ranAt: string;
  prunedTaskMemories: string[];
  dedupedPastReports: number;
  updatedPatternsNote: boolean;
  synthesizedNotes: string[];
  summary: string;
}

export interface DreamOptions {
  now?: Date;
  retainTaskDays?: number;
  /** Optional LLM synthesis hook for deeper cross-session curation. */
  consultChief?: (input: {
    recentTasksSummary: string;
    existingNotesIndex: string;
  }) => Promise<Array<{ key: string; title: string; summary?: string; content: string }>>;
}

/**
 * Periodic / on-demand memory curation ("Dreaming"):
 * 1. Prunes stale `task:<taskId>` progress files for terminal/deleted tasks past `retainTaskDays`.
 * 2. Deduplicates `reports/past-reports.md` and caps its length.
 * 3. Synthesizes recurring task failure/repair patterns into `note:dream-patterns` (0-Token deterministic pass).
 * 4. Optionally invokes `consultChief` to curate higher-level user preference notes.
 */
export class MemoryDreamer {
  constructor(
    private readonly deps: {
      memoryStore: MemoryStore;
      taskStore: TaskStore;
      db?: Database;
    },
  ) {}

  async runDreamCycle(options: DreamOptions = {}): Promise<DreamReport> {
    const nowDate = options.now ?? new Date();
    const nowIso = toIso(nowDate);
    const retainMs = (options.retainTaskDays ?? 7) * 24 * 60 * 60 * 1000;
    const prunedTaskMemories: string[] = [];

    // 1. Prune stale task progress memories
    for (const entry of this.deps.memoryStore.list("task_progress")) {
      const taskId = entry.memoryKey.replace(/^task:/, "");
      const task = this.deps.taskStore.get(taskId);
      const terminal = !task || task.status === "completed" || task.status === "failed" || task.status === "stopped";
      if (!terminal) continue;
      const ageMs = nowDate.getTime() - Date.parse(task?.updatedAt ?? entry.updatedAt);
      if (!task || ageMs >= retainMs) {
        if (this.deps.memoryStore.delete(entry.memoryKey)) {
          prunedTaskMemories.push(entry.memoryKey);
        }
      }
    }

    // 2. Deduplicate past reports
    let dedupedPastReports = 0;
    const past = this.deps.memoryStore.read("past_reports");
    if (past && past.content.trim()) {
      const rawLines = past.content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const seen = new Set<string>();
      const unique: string[] = [];
      for (const line of rawLines) {
        const normalized = line.replace(/^-\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}\s+/, "");
        if (seen.has(normalized)) {
          dedupedPastReports += 1;
          continue;
        }
        seen.add(normalized);
        unique.push(line);
      }
      const trimmed = unique.slice(-40);
      if (dedupedPastReports > 0 || trimmed.length !== rawLines.length) {
        this.deps.memoryStore.write({
          key: "past_reports",
          category: "past_reports",
          title: "Recent Past Reports",
          summary: `最近 ${trimmed.length} 条已汇报摘要`,
          content: trimmed.join("\n"),
          updatedBy: "dreamer",
          now: nowIso,
        });
      }
    }

    // 3. Deterministic cross-task pattern summary (0-Token)
    const recentTasks = this.deps.taskStore.listTasks(30, undefined, { archived: "all" });
    const failureCounts = new Map<string, { count: number; taskIds: string[] }>();
    let completedCount = 0;
    let failedCount = 0;
    for (const t of recentTasks) {
      if (t.status === "completed") completedCount += 1;
      if (t.status === "failed") {
        failedCount += 1;
        const reason = (t.failureReason ?? "unknown_failure").trim().slice(0, 100);
        const bucket = failureCounts.get(reason) ?? { count: 0, taskIds: [] };
        bucket.count += 1;
        if (bucket.taskIds.length < 3) bucket.taskIds.push(t.taskId.slice(0, 8));
        failureCounts.set(reason, bucket);
      }
    }

    let updatedPatternsNote = false;
    if (recentTasks.length > 0) {
      const topFailures = [...failureCounts.entries()]
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 5)
        .map(([reason, info]) => `- (${info.count}x) ${reason} — tasks: ${info.taskIds.join(", ")}`);
      const body = [
        `# 近期任务复盘摘要（Dreaming @ ${nowIso.slice(0, 16)}）`,
        `- 统计窗口：最近 ${recentTasks.length} 个任务（完成 ${completedCount}，失败 ${failedCount}）`,
        ...(topFailures.length > 0 ? ["", "## 高频失败模式", ...topFailures] : ["", "近期无重复失败模式。"]),
      ].join("\n");
      this.deps.memoryStore.write({
        key: "note:dream-patterns",
        category: "note",
        title: "近期任务复盘与模式",
        summary: `最近 ${recentTasks.length} 项任务：完成 ${completedCount} / 失败 ${failedCount}`,
        content: body,
        updatedBy: "dreamer",
        now: nowIso,
      });
      updatedPatternsNote = true;
    }

    // 3b. Prune old terminal event_inbox and message_outbox rows (> 30 days)
    if (this.deps.db) {
      const cutoffIso = toIso(new Date(nowDate.getTime() - 30 * 24 * 60 * 60 * 1000));
      try {
        this.deps.db
          .prepare("DELETE FROM event_inbox WHERE status IN ('done', 'dead') AND updated_at < ?")
          .run(cutoffIso);
        this.deps.db
          .prepare("DELETE FROM message_outbox WHERE status IN ('sent', 'suppressed', 'failed') AND updated_at < ?")
          .run(cutoffIso);
      } catch {
        // ignore if tables are not present in isolated unit tests
      }
    }

    // 4. Optional LLM synthesis
    const synthesizedNotes: string[] = [];
    if (options.consultChief && recentTasks.length > 0) {
      const recentTasksSummary = recentTasks
        .slice(0, 15)
        .map((t) => `- ${t.taskId.slice(0, 8)} [${t.status}] ${t.titleOverride || t.taskId.slice(0, 8)}${t.failureReason ? ` (fail: ${t.failureReason})` : ""}`)
        .join("\n");
      const existingNotesIndex = this.deps.memoryStore
        .list("note")
        .map((n) => `- ${n.memoryKey}: ${n.title} — ${n.summary}`)
        .join("\n");
      try {
        const proposals = await options.consultChief({ recentTasksSummary, existingNotesIndex });
        for (const item of proposals.slice(0, 3)) {
          if (!item.title?.trim() || !item.content?.trim()) continue;
          const saved = this.deps.memoryStore.write({
            key: item.key,
            category: "note",
            title: item.title,
            summary: item.summary,
            content: item.content,
            updatedBy: "dreamer_llm",
            now: nowIso,
          });
          synthesizedNotes.push(saved.memoryKey);
        }
      } catch {
        // Non-fatal: deterministic curation still succeeded.
      }
    }

    const summary = `Dreaming 完成：清理过期任务记忆 ${prunedTaskMemories.length} 项，去重历史汇报 ${dedupedPastReports} 条${updatedPatternsNote ? "，已更新模式复盘笔记" : ""}。`;
    return {
      ranAt: nowIso,
      prunedTaskMemories,
      dedupedPastReports,
      updatedPatternsNote,
      synthesizedNotes,
      summary,
    };
  }
}
