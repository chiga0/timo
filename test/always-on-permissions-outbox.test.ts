import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { runAlwaysOnEvals } from "../src/always-on/evals.js";
import { MessageOutboxDispatcher, MessageOutboxStore } from "../src/always-on/message-outbox.js";
import { DeferredCallStore, formatResolvedDeferredCallsBlock } from "../src/auth/deferred.js";
import { RiskClassifier } from "../src/auth/risk-classifier.js";
import { defaultConfig } from "../src/config.js";
import { CapabilityMcpGateway } from "../src/gateway/mcp-gateway.js";
import { MemoryStore } from "../src/memory/store.js";
import { TaskService } from "../src/service/task-service.js";
import { ChatStore, ChatStreamBus } from "../src/store/chat.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "timo-perm-outbox-test-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

test("DeferredCallStore & RiskClassifier: blocks destructive args, escalates prod mismatch, and resumes approved call", async () => {
  await withTempDir(async (home) => {
    const { service, db } = TaskService.open(defaultConfig({}, home));
    const deferredCalls = new DeferredCallStore(db);
    const riskClassifier = new RiskClassifier();
    const gateway = new CapabilityMcpGateway({ service, deferredCalls, riskClassifier });

    gateway.registerTool({
      name: "demo_exec",
      description: "Demo tool",
      requiredAction: "read_logs",
      requiredEnvironment: "staging",
      inputSchema: { type: "object", properties: { command: { type: "string" }, url: { type: "string" } } },
      handler: async (args) => ({ data: { ok: true, args } }),
    });

    await gateway.start();
    // A review cannot invoke arbitrary tools. Exercise risk classification after the tool-visibility gate.
    const task = service.createTask({
      requestId: "def-1", kind: "repo_delivery", requestText: "Test deferred calls",
      repos: [{ name: "fixture", sourcePath: home, baseRef: "HEAD" }],
    });
    const client = new McpClient({ name: "worker-risk", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(gateway.issueUrl(task.taskId, 1))));

      // 1. Destructive command -> RISK_BLOCKED with saferAlternative
      const blocked = await client.callTool({
        name: "demo_exec",
        arguments: { command: "rm -rf /" },
      });
      assert.equal(blocked.isError, true);
      const blockedJson = JSON.parse((blocked.content as Array<{ text: string }>)[0]!.text) as {
        code: string;
        saferAlternative: string;
      };
      assert.equal(blockedJson.code, "RISK_BLOCKED");
      assert.ok(blockedJson.saferAlternative.length > 0);

      // 2. Prod URL inside staging tool -> escalated to Tier 2 & recorded in deferred_calls
      const escalated = await client.callTool({
        name: "demo_exec",
        arguments: { url: "https://api.prod.internal/logs" },
      });
      assert.equal(escalated.isError, false);
      const escJson = JSON.parse((escalated.content as Array<{ text: string }>)[0]!.text) as {
        decision: string;
        paused: boolean;
        deferredCallId: string;
        escalatedByRiskClassifier: boolean;
      };
      assert.equal(escJson.decision, "needs_human");
      assert.equal(escJson.paused, true);
      assert.equal(escJson.escalatedByRiskClassifier, true);
      assert.ok(escJson.deferredCallId);

      // 3. Human approves -> deferred call becomes approved & formatted for resume prompt
      service.resolveAuthorization(task.taskId, { action: "read_logs", approved: true, reason: "ok for this check" });
      const approved = service.listDeferredCalls(task.taskId).filter((c) => c.status === "approved");
      assert.equal(approved.length, 1);
      const resumeBlock = formatResolvedDeferredCallsBlock(approved);
      assert.match(resumeBlock, /Resolved Deferred Tool Calls/);
      assert.match(resumeBlock, /demo_exec/);

      // 4. Retrying the approved tool call executes cleanly instead of looping back into needs_human_decision
      const retryRes = await client.callTool({
        name: "demo_exec",
        arguments: { url: "https://api.prod.internal/logs" },
      });
      assert.equal(retryRes.isError, false);
      const retryJson = JSON.parse((retryRes.content as Array<{ text: string }>)[0]!.text) as { ok?: boolean; paused?: boolean };
      assert.equal(retryJson.ok, true);
      assert.equal(retryJson.paused, undefined);

      // 5. RiskClassifier prose-field & flag-order checks
      assert.equal(
        riskClassifier.evaluate({
          toolName: "timo_create_or_update_mr",
          args: { title: "Fix graceful shutdown timeout", body: "Handles shutdown cleanly" },
        }).decision,
        "safe",
      );
      assert.equal(
        riskClassifier.evaluate({
          toolName: "shell_exec",
          args: { command: "rm -fr /" },
        }).decision,
        "block_with_guidance",
      );

      deferredCalls.markResumed(approved.map((c) => c.callId));
      assert.equal(service.listDeferredCalls(task.taskId)[0]?.status, "resumed");
    } finally {
      await client.close();
      await gateway.close();
      service.close();
    }
  });
});

test("Audit regressions: Chinese outbox alerts never collide & appendPastReport error never reverts sent message", async () => {
  await withTempDir((home) => {
    const { service, db } = TaskService.open(defaultConfig({}, home));
    try {
      const chatStore = new ChatStore(db);
      const chatBus = new ChatStreamBus();
      const memoryStore = new MemoryStore(home, db);
      const outbox = new MessageOutboxStore(db, { memoryStore });
      const dispatcher = new MessageOutboxDispatcher({ outboxStore: outbox, chatStore, chatBus, memoryStore });

      const a = outbox.enqueue({
        category: "timer_report",
        dedupeKey: "timer:tmr-1:支付服务挂了",
        title: "支付服务告警",
        body: "支付服务 502",
      });
      dispatcher.flush();
      const b = outbox.enqueue({
        category: "timer_report",
        dedupeKey: "timer:tmr-1:数据库磁盘满了",
        title: "数据库磁盘告警",
        body: "磁盘使用率 99%",
      });
      assert.equal(a.suppressed, false);
      assert.equal(b.suppressed, false, "distinct Chinese alerts must not collide in past_reports");

      // Simulate appendPastReport throwing after chat delivery
      const brokenMemory = {
        ...memoryStore,
        appendPastReport() {
          throw new Error("disk full");
        },
      } as unknown as MemoryStore;
      const d2 = new MessageOutboxDispatcher({ outboxStore: outbox, chatStore, chatBus, memoryStore: brokenMemory });
      const res = d2.flush();
      assert.equal(res.delivered, 1);
      assert.equal(outbox.get(b.message.outboxId)?.status, "sent", "post-send memory failure must NOT revert status to pending");
    } finally {
      service.close();
    }
  });
});

test("MessageOutbox enforces quiet hours, digest coalescing, past_reports dedupe, and never touches Inbox", async () => {
  await withTempDir((home) => {
    const { service, db } = TaskService.open(defaultConfig({}, home));
    try {
      const chatStore = new ChatStore(db);
      const chatBus = new ChatStreamBus();
      const memoryStore = new MemoryStore(home, db);
      const prefs = {
        proactiveEnabled: true,
        quietHoursEnabled: true,
        quietHoursStart: "22:00",
        quietHoursEnd: "08:00",
        digestIntervalMinutes: 30,
      };
      const outbox = new MessageOutboxStore(db, { memoryStore, preferences: () => prefs });
      const dispatcher = new MessageOutboxDispatcher({ outboxStore: outbox, chatStore, chatBus, memoryStore });

      const night = new Date(2026, 11, 8, 23, 15, 0, 0);
      const normal = outbox.enqueue({
        category: "timer_report",
        urgency: "normal",
        dedupeKey: "night-check-1",
        title: "夜间巡检",
        body: "发现 1 个待审 PR",
        now: night,
      });
      assert.equal(normal.message.status, "deferred_quiet");
      assert.equal(dispatcher.flush(night).delivered, 0);

      // Next morning 08:05 -> delivers and records past_reports
      const morning = new Date(2026, 11, 9, 8, 5, 0, 0);
      assert.equal(dispatcher.flush(morning).delivered, 1);
      assert.equal(memoryStore.hasRecentReport("night-check-1"), true);

      // Repeat with same dedupeKey -> suppressed
      const dup = outbox.enqueue({
        category: "timer_report",
        urgency: "normal",
        dedupeKey: "night-check-1",
        title: "夜间巡检",
        body: "发现 1 个待审 PR",
        now: morning,
      });
      assert.equal(dup.suppressed, true);

      // Product Invariant #3: proactive outbox NEVER pollutes 「待我处理」
      assert.equal(service.listInbox().length, 0);
    } finally {
      service.close();
    }
  });
});

test("runAlwaysOnEvals() passes all 10 behavioral and safety eval cases", async () => {
  const report = await runAlwaysOnEvals();
  assert.equal(report.total, 10);
  assert.equal(report.failed, 0, `Eval failures: ${JSON.stringify(report.cases.filter((c) => !c.passed))}`);
  assert.equal(report.passed, 10);
});

test("a suppressed timer occurrence stays suppressed when its retry rephrases a pending report", async () => {
  await withTempDir(home => {
    const { service, db } = TaskService.open(defaultConfig({}, home));
    try {
      const outbox = new MessageOutboxStore(db);
      const report = { category: "timer_report" as const, dedupeKey: "timer:check:1", title: "检查", body: "完成" };
      outbox.enqueue({ ...report, timerEventId: "first" });
      const suppressed = outbox.enqueue({ ...report, timerEventId: "second" });
      assert.equal(suppressed.suppressed, true);
      const retry = outbox.enqueue({ ...report, timerEventId: "second", body: "已完成", dedupeKey: "timer:check:2" });
      assert.equal(retry.message.outboxId, suppressed.message.outboxId);
      assert.equal(retry.suppressed, true);
      assert.equal(outbox.list().filter(m => m.status !== "suppressed").length, 1);
    } finally {
      service.close();
    }
  });
});
