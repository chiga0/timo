import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskService } from "../src/service/task-service.js";
import { TaskStore } from "../src/store/tasks.js";
import { defaultConfig } from "../src/config.js";

const log = () => new TextEncoder().encode("2026-11-26T00:00:01Z alpha CONNECT\n");

test("repeated undelivered notifications of one kind are recorded separately", () => {
  const home = mkdtempSync(join(tmpdir(), "timo-notify-"));
  try {
    const { service, db } = TaskService.open(defaultConfig({}, home));
    const created = service.createTask({ requestId: "n1", log: log() });
    const store = new TaskStore(db);
    store.enqueueNotification(created.taskId, "waiting_t3_auth", { attempt: 1 }, "2026-01-01T00:00:01.000Z");
    store.enqueueNotification(created.taskId, "waiting_t3_auth", { attempt: 2 }, "2026-01-01T00:00:02.000Z");
    const pending = store.undeliveredNotifications(created.taskId);
    assert.equal(pending.length, 2);
    assert.deepEqual(
      pending.map((item) => item.body),
      [{ attempt: 1 }, { attempt: 2 }],
    );

    // Delivering the first batch allows the next one to be queued as history.
    store.markNotificationsDelivered(created.taskId, "2026-01-01T00:00:03.000Z");
    store.enqueueNotification(created.taskId, "waiting_t3_auth", { attempt: 3 }, "2026-01-01T00:00:04.000Z");
    assert.equal(store.undeliveredNotifications(created.taskId).length, 1);
    service.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("unread results consolidate completions by task and can be acknowledged independently of the inbox", () => {
  const home = mkdtempSync(join(tmpdir(), "timo-results-"));
  const { service, db } = TaskService.open(defaultConfig({}, home));
  try {
    const task = service.createTask({ requestId: "review-1", kind: "review", requestText: "回顾合成材料" });
    service.completeAssistantChat(task.taskId, "run-1", "合成分析结论。");
    const store = new TaskStore(db);
    store.enqueueNotification(task.taskId, "task_completed", {}, "2099-01-01T00:00:00.000Z");
    const unread = service.unreadResults();
    assert.equal(unread.count, 1);
    assert.equal(unread.latest?.taskId, task.taskId);
    assert.equal(unread.latest?.summary, "合成分析结论。");
    assert.deepEqual(service.listInbox(), []);
    service.markResultRead(unread.latest!.notificationId);
    assert.deepEqual(service.unreadResults(), { count: 0, latest: null });
    assert.equal(service.getTask(task.taskId).status, "completed");
  } finally {
    service.close();
    rmSync(home, { recursive: true, force: true });
  }
});
