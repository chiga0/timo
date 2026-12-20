import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { RunStreamEvent } from "../adapters/execution.js";

const activityText = {
  reading: "正在查阅文件或搜索资料",
  editing: "正在编辑文件",
  command: "正在运行命令",
  working: "正在处理任务",
  settling: "代理已生成结果，正在收尾",
  error: "执行器报告异常，正在跟进",
} as const;

// Only a fixed label may leave the per-run stream. Never forward tool arguments,
// reasoning, command output or free-form executor text to the global chat.
function activityFor(event: RunStreamEvent): keyof typeof activityText | undefined {
  if (event.type === "patch") return "editing";
  if (event.type === "error") return "error";
  if (event.type === "shell") return "command";
  if (event.type === "status" && event.summary === "已生成结论正文，等待执行器收尾…") return "settling";
  if (event.type !== "tool_call") return;
  const tool = event.summary.split("(", 1)[0]!.trim().toLowerCase();
  if (/^(read|read_file|read_many_files|list_directory|ls|grep|grep_search|glob|find|search)$/.test(tool)) return "reading";
  if (/^(edit|write|write_file|apply_patch|replace|multiedit)$/.test(tool)) return "editing";
  if (/^(shell|bash|run_shell_command|exec_command)$/.test(tool)) return "command";
  return "working";
}

/**
 * Live run stream storage. Each run is an append-only NDJSON file at
 * `<home>/runs/<taskId>/<runId>.ndjson`.
 *
 * This file is deliberately separate from `task_events`: process telemetry must
 * never reach the main conversation, the inbox, or the business event ledger
 * (docs/architecture.md "写入通道物理隔离").
 */
export interface LatestTaskProgress {
  taskId: string;
  runId: string;
  type: RunStreamEvent["type"];
  activity: keyof typeof activityText;
  summary: string;
  at: number;
}

export class RunStreamStore {
  private readonly listeners = new Map<string, Set<(event: RunStreamEvent) => void>>();
  private readonly globalListeners = new Set<(event: LatestTaskProgress) => void>();
  private readonly latestByTask = new Map<string, LatestTaskProgress>();

  constructor(private readonly home: string) {}

  pathFor(taskId: string, runId: string): string {
    return join(this.home, "runs", sanitize(taskId), `${sanitize(runId)}.ndjson`);
  }

  append(event: RunStreamEvent): void {
    const path = this.pathFor(event.taskId, event.runId);
    mkdirSync(join(this.home, "runs", sanitize(event.taskId)), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    const key = streamKey(event.taskId, event.runId);
    const subs = this.listeners.get(key);
    if (subs) {
      for (const listener of [...subs]) {
        try {
          listener(event);
        } catch {
          // A broken subscriber must never interrupt stream persistence.
        }
      }
    }
    const previous = this.latestByTask.get(event.taskId);
    if (previous && event.at < previous.at) return;
    const newRun = previous?.runId !== event.runId;
    const activity = activityFor(event) ?? (newRun ? "working" : undefined);
    if (!activity) return;
    const progress: LatestTaskProgress = {
      taskId: event.taskId, runId: event.runId, type: event.type, at: event.at,
      activity, summary: activityText[activity],
    };
    this.latestByTask.set(event.taskId, progress);
    if (!newRun && previous?.activity === activity) return;
    for (const listener of [...this.globalListeners]) {
      try {
        listener(progress);
      } catch {
        // Ignore broken global subscriber.
      }
    }
  }

  /** Global subscribers only receive safe task card transitions. */
  subscribeProgress(listener: (event: LatestTaskProgress) => void): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  /** Latest non-empty progress summary observed for a task. */
  latestProgress(taskId: string): LatestTaskProgress | undefined {
    return this.latestByTask.get(taskId);
  }

  /** Subscribes to live events appended for one `(taskId, runId)` stream. */
  subscribe(taskId: string, runId: string, listener: (event: RunStreamEvent) => void): () => void {
    const key = streamKey(taskId, runId);
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(key);
    };
  }

  /** Reads a run back from disk, oldest first. */
  read(taskId: string, runId: string, afterSeq = 0): RunStreamEvent[] {
    const path = this.pathFor(taskId, runId);
    if (!existsSync(path)) return [];
    const events: RunStreamEvent[] = [];
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        const event = JSON.parse(line) as RunStreamEvent;
        if (event.seq > afterSeq) events.push(event);
      } catch {
        // A torn last line after a crash is skipped, not fatal.
      }
    }
    return events;
  }

  /** Run ids recorded for a task, newest first. */
  listRuns(taskId: string): string[] {
    const dir = join(this.home, "runs", sanitize(taskId));
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith(".ndjson"))
      .map((name) => name.slice(0, -".ndjson".length))
      .sort()
      .reverse();
  }

  /** Removes all persisted run stream files for a deleted task. */
  removeTask(taskId: string): void {
    this.latestByTask.delete(taskId);
    const dir = join(this.home, "runs", sanitize(taskId));
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Keeps a task/run id from escaping the runs directory. Dots are collapsed so a
 * crafted id like `../..` cannot produce a traversal segment.
 */
function streamKey(taskId: string, runId: string): string {
  return `${sanitize(taskId)}:${sanitize(runId)}`;
}

function sanitize(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
  return cleaned === "" ? "_" : cleaned;
}
