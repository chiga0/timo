import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("initial workbench renders pending data without false empty lists, task states or destructive controls", async t => {
  // Render the real TSX without opening a port or connecting to a user's service.
  const vite = await createServer({
    configFile: "web/vite.config.ts",
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: "error",
  });
  t.after(() => vite.close());
  const { Sidebar } = await vite.ssrLoadModule("/src/components/Sidebar.tsx");
  const { Thread } = await vite.ssrLoadModule("/src/components/Thread.tsx");
  const { AlwaysOnTab } = await vite.ssrLoadModule("/src/components/settings/AlwaysOnTab.tsx");
  const sidebar = (taskLoad: string) => renderToStaticMarkup(createElement(Sidebar, { taskLoad, tasks: [], inbox: [] }));
  assert.match(sidebar("loading"), /正在加载任务/);
  assert.doesNotMatch(sidebar("loading"), /暂无后台任务/);
  assert.match(sidebar("error"), /任务更新失败.*重试/);
  assert.doesNotMatch(sidebar("error"), /暂无后台任务/);
  assert.match(sidebar("ready"), /暂无后台任务/);

  const card = (status?: string, task = {}, live?: object) => renderToStaticMarkup(createElement(Thread, {
    messages: [{ messageId: "m", taskId: "test", role: "task_card", content: "核对合成材料", status: "done" }],
    tasks: status ? [{ taskId: "test", status, title: "核对合成材料", resultSummary: "核对通过", ...task }] : [],
    inbox: [], liveProgress: live ? { test: live } : {},
  }));
  assert.match(card(), /状态待同步/);
  assert.doesNotMatch(card(), /已接单|停止任务|重试任务|已删除/);
  assert.match(card("running"), /停止任务/);
  assert.match(card("completed"), /核对通过/);
  assert.doesNotMatch(card("completed"), /停止任务/);

  await t.test("task elapsed time is based on creation and only shown while active", t => {
    const now = Date.parse("2026-01-01T10:00:00Z");
    t.mock.timers.enable({ apis: ["Date"], now });
    const task = { createdAt: new Date(now - 125000).toISOString() };
    for (const status of ["accepted", "running", "verifying"]) assert.match(card(status, task), /已用 02:05/);
    t.mock.timers.tick(3600000);
    assert.match(card("running", task), /已用 1:02:05/);
    for (const status of ["waiting", "stopping", "stopped", "completed", "failed"]) {
      assert.doesNotMatch(card(status, task), /live-task-elapsed/);
    }
    assert.doesNotMatch(card("running", { createdAt: "invalid" }), /live-task-elapsed|NaN/);
  });

  await t.test("only current, recognized activity may replace regular running progress", () => {
    const raw = "watchdog handoff 会诊 synthetic-secret";
    const task = { updatedAt: new Date(1000).toISOString(), progress: { current: "正在核对进度" }, liveSummary: raw };
    const snapshot = { ...task, activity: "reading", liveAt: 2000 };
    const stream = { at: 3000, activity: "editing", summary: raw };
    assert.match(card("running", { ...task, progress: { current: "正在按要求精简报告" } }, { ...stream, activity: "working" }), /正在按要求精简报告/);
    assert.match(card("running", snapshot, stream), /正在编辑文件/);
    assert.match(card("running", snapshot, { ...stream, at: 1500 }), /正在查阅文件或搜索资料/);
    assert.match(card("running", task, { ...stream, at: 500 }), /正在核对进度/);
    for (const activity of [undefined, "constructor", "unknown"]) {
      const old = card("running", task, { ...stream, type: "error", activity });
      assert.match(old, /正在核对进度/);
      assert.doesNotMatch(old, /synthetic-secret|异常|会诊/);
    }
    assert.match(card("running", { ...snapshot, coordinated: true }, stream), /正在核对进度/);
    assert.match(card("running", { ...snapshot, progress: { current: "需要确认", needsUser: true } }, stream), /需要确认/);
    for (const status of ["accepted", "waiting", "verifying", "stopping", "failed", "stopped", "completed"]) {
      assert.doesNotMatch(card(status, snapshot, stream), /正在编辑文件|正在查阅文件|synthetic-secret/);
    }
  });

  await t.test("deliberation keeps elapsed times visible and folds role instructions with the report", async () => {
    const { TaskDetailView } = await vite.ssrLoadModule("/src/components/TaskDetailView.tsx");
    const render = (deliberation: boolean) => renderToStaticMarkup(createElement(TaskDetailView, {
      events: [], executors: [], inbox: [], runIds: [], runEvents: [], proposals: [],
      detail: { taskId: "review", kind: "review", status: "completed", deliberation, inputDigest: "fixture",
        createdAt: "2026-01-01T10:00:00Z", updatedAt: "2026-01-01T10:03:00Z",
        reviewSteps: [{ id: "revision", taskId: "step", executorId: "pi", dependsOn: [],
          requestText: "核对每项意见", report: "修订完成", status: "completed",
          lastActivityAt: "2026-01-01T10:03:00Z", durationMs: 123000 }] },
    }));
    assert.match(render(true), /用时 2m 3s.*<details><summary>查看报告与分工<.*核对每项意见.*<\/details>/s);
    assert.match(render(false), /核对每项意见.*<details><summary>查看分析报告/s);
  });

  const timers = renderToStaticMarkup(createElement(AlwaysOnTab, { api: {}, draft: {} }));
  assert.match(timers, /正在加载自动跟进列表/);
  assert.doesNotMatch(timers, /尚未安排自动跟进/);
});
