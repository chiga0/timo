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

  const card = (status?: string) => renderToStaticMarkup(createElement(Thread, {
    messages: [{ messageId: "m", taskId: "test", role: "task_card", content: "核对合成材料", status: "done" }],
    tasks: status ? [{ taskId: "test", status, title: "核对合成材料", resultSummary: "核对通过" }] : [],
    inbox: [], liveProgress: {},
  }));
  assert.match(card(), /状态待同步/);
  assert.doesNotMatch(card(), /已接单|停止任务|重试任务|已删除/);
  assert.match(card("running"), /停止任务/);
  assert.match(card("completed"), /核对通过/);
  assert.doesNotMatch(card("completed"), /停止任务/);

  const timers = renderToStaticMarkup(createElement(AlwaysOnTab, { api: {}, draft: {} }));
  assert.match(timers, /正在加载自动跟进列表/);
  assert.doesNotMatch(timers, /尚未安排自动跟进/);
});
