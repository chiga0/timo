import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutorRegistry, type ExecutionAdapter, type RunStreamEvent } from "../src/adapters/execution.js";
import { T3ExecutionAdapter } from "../src/adapters/t3-adapter.js";
import { defaultConfig } from "../src/config.js";
import { TaskRunner } from "../src/service/runner.js";
import type { ExecutionObservation } from "../src/service/task-recovery.js";
import { TaskService } from "../src/service/task-service.js";
import { ArtifactStore } from "../src/store/artifacts.js";
import { TaskStore } from "../src/store/tasks.js";
import { WorkspaceManager } from "../src/workspace/manager.js";
import { FakeT3 } from "./support/fake-t3.js";

function setup(spawn: ExecutionAdapter["spawn"]) {
  const home = mkdtempSync(join(tmpdir(), "timo-attempt-"));
  const opened = TaskService.open(defaultConfig({}, home));
  const { service } = opened;
  const store = new TaskStore(opened.db);
  const executors = new ExecutorRegistry();
  executors.register({
    id: "fixture", spawn,
    async probe() { return { id: "fixture", kind: "cli", available: true, capabilities: {} }; },
    async interrupt() { return { interrupted: false }; },
    async resume() { throw Error("unexpected resume"); },
    async steer() { return { accepted: false }; },
  });
  const { taskId } = service.createTask({ requestId: "review", requestText: "合成审查", kind: "review", executorId: "fixture" });
  const tokens: string[] = [];
  const runner = new TaskRunner({
    ...opened, store, executors, artifacts: ArtifactStore.create(home),
    workspaces: new WorkspaceManager({ home: join(home, "workspaces") }),
    t3: null, clientFactory: async () => { throw Error("unexpected T3"); },
    pollIntervalMs: 10, waitTimeoutMs: 10, runDeadlineMs: 0, watchdog: null, log() {},
    mcpGateway: {
      issueUrl() { tokens.push("issue"); return "https://fixture.invalid/"; },
      revoke() { tokens.push("revoke"); },
    },
  });
  return {
    runner, service, taskId, store, tokens,
    observation: () => store.getEvidence<ExecutionObservation>(taskId, "executionObservation")!,
    async dispose() { await runner.stop(); service.close(); rmSync(home, { recursive: true, force: true }); },
  };
}

test("同代重试拒绝前一轮迟到的遥测、报告和验收，重试前撤销旧工具权限", async () => {
  let late!: (event: RunStreamEvent) => void;
  let prior = "";
  const h = setup(async ({ runId, taskId }, emit) => {
    if (!prior) {
      late = emit;
      prior = runId;
      return { runId, externalId: null, status: "failed", output: "", exitCode: 1 };
    }
    late({ taskId, runId: prior, type: "patch", at: Date.now(), seq: 10, summary: "旧轮", data: { files: ["stale"] } });
    assert.equal(h.service.completeAssistantChat(taskId, prior, "错误结论", 1).status, "ignored_stale_run");
    assert.equal(h.service.acceptCandidate(taskId, {}, prior, 1).status, "ignored_stale_run");
    assert.equal(h.service.recordPipelineVerification(taskId, prior, {
      candidateDigest: "old", status: "accepted", boundCommits: {}, verifierVersion: "fixture", steps: [], findings: [],
    }, { expectedGeneration: 1 }).status, "ignored_stale_run");
    return { runId, externalId: null, status: "succeeded", output: "当前结论", exitCode: 0 };
  });
  try {
    await h.runner.runOnce();
    assert.deepEqual(h.tokens, ["issue", "revoke", "issue", "revoke"]);
    assert.equal(h.store.get(h.taskId)?.result?.assistantText, "当前结论");
    assert.deepEqual(h.store.getEvidence(h.taskId, "changedFiles") ?? [], []);
    assert.equal(h.observation().state, "exited");
    assert.notEqual(h.observation().runId, prior);
  } finally { await h.dispose(); }
});

test("无归属的结果按失联处理，先隔离换代再继续", async () => {
  let calls = 0;
  const h = setup(async ({ runId }) => {
    calls++;
    return { runId: calls === 1 ? "foreign" : runId, status: "succeeded", externalId: null, output: "报告", exitCode: 0 };
  });
  try {
    await h.runner.runOnce();
    const old = h.observation();
    assert.equal(old.state, "lost");
    assert.equal(h.store.get(h.taskId)?.result, null);
    await h.runner.runOnce();
    assert.equal(calls, 1);
    assert.equal(h.store.executionFor(h.taskId)?.generation, 2);
    await h.runner.runOnce();
    assert.equal(h.store.get(h.taskId)?.status, "completed");
    assert.deepEqual(h.store.getEvidence(h.taskId, `executionObservation:${old.runId}`), old);
  } finally { await h.dispose(); }
});

test("未证实启动时不宣称退出，停止请求无回执时保持不确定", async () => {
  const h = setup(async () => { throw Error("no launch receipt"); });
  try {
    await h.runner.runOnce();
    assert.equal(h.observation().state, "start_unknown");
    h.service.stopTask(h.taskId);
    await h.runner.runOnce();
    assert.equal(h.store.get(h.taskId)?.status, "stopped");
    assert.equal(h.observation().state, "stop_unknown");
  } finally { await h.dispose(); }
});

test("T3 适配器保留本地派发身份，回查与中断使用上游运行编号", async () => {
  const fake = new FakeT3();
  const adapter = new T3ExecutionAdapter({ clientFactory: async () => fake });
  const result = await adapter.spawn({ taskId: "task", runId: "local", prompt: "fixture", cwd: tmpdir() }, () => {});
  assert.equal(result.status, "succeeded");
  assert.equal(result.runId, "local");
  await adapter.interrupt(result.runId);
  assert.deepEqual(fake.stops, [{ threadId: "thread-1", runId: "run-1" }]);
});

test("先收到活动再失联时保留 lost 观察，恢复前撤销本轮授权", async () => {
  const h = setup(async ({ taskId, runId }, emit) => {
    emit({ taskId, runId, type: "status", seq: 1, at: Date.now(), summary: "处理中" });
    throw Error("stream disconnected");
  });
  try {
    await h.runner.runOnce();
    assert.equal(h.observation().state, "lost");
    assert.deepEqual(h.tokens, ["issue", "revoke"]);
    assert.equal(h.store.get(h.taskId)?.status, "running");
    await h.runner.runOnce();
    assert.equal(h.store.executionFor(h.taskId)?.generation, 2);
    assert.equal(h.store.getEvidence(h.taskId, "attemptsUsed"), 1);
  } finally { await h.dispose(); }
});
