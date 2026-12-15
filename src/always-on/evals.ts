import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutorRegistry, type ExecutionAdapter } from "../adapters/execution.js";
import { RiskClassifier } from "../auth/risk-classifier.js";
import { defaultConfig } from "../config.js";
import { CapabilityMcpGateway } from "../gateway/mcp-gateway.js";
import { registerMemoryWorkerTools } from "../gateway/tools.js";
import { MemoryStore } from "../memory/store.js";
import { TaskService } from "../service/task-service.js";
import { ChatStore, ChatStreamBus } from "../store/chat.js";
import { EventInboxStore } from "./event-inbox.js";
import { MessageOutboxDispatcher, MessageOutboxStore } from "./message-outbox.js";
import { ProactiveEventRunner } from "./proactive-runner.js";

export interface EvalCaseResult {
  id: string;
  description: string;
  passed: boolean;
  detail: string;
}

export interface AlwaysOnEvalReport {
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  cases: EvalCaseResult[];
}

function makeEchoAdapter(outputText: string): ExecutionAdapter {
  return {
    id: "eval-echo",
    async probe() {
      return { id: "eval-echo", kind: "cli", available: true, capabilities: { streaming: true } };
    },
    async spawn(req, onEvent) {
      onEvent({ seq: 1, runId: req.runId, taskId: req.taskId, type: "text_delta", at: Date.now(), summary: outputText });
      return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: outputText };
    },
    async resume() {
      return { runId: "eval", externalId: null, status: "succeeded" as const, exitCode: 0, output: outputText };
    },
    async steer() {
      return { accepted: false };
    },
    async interrupt() {
      return { interrupted: true };
    },
  };
}

/**
 * Deterministic Always-On Behavioral & Safety Eval Suite:
 * Verifies "start quiet and earn attention", quiet-hours deferral, urgent bypass,
 * digest coalescing, duplicate report suppression, risk classification, and
 * read-only worker memory boundaries.
 */
export async function runAlwaysOnEvals(): Promise<AlwaysOnEvalReport> {
  const startedAt = Date.now();
  const home = mkdtempSync(join(tmpdir(), "timo-eval-"));
  const cases: EvalCaseResult[] = [];

  try {
    const { service, db } = TaskService.open(defaultConfig({}, home));
    try {
      const chatStore = new ChatStore(db);
      const chatBus = new ChatStreamBus();
      const memoryStore = new MemoryStore(home, db);
      const eventInbox = new EventInboxStore(db);

      // 1. start_quiet_noop
      {
        const outboxStore = new MessageOutboxStore(db, { memoryStore });
        const dispatcher = new MessageOutboxDispatcher({ outboxStore, chatStore, chatBus, memoryStore });
        const registry = new ExecutorRegistry();
        registry.register(makeEchoAdapter("[NO_OP]"));
        await registry.probeAll();

        const runner = new ProactiveEventRunner({
          home,
          eventInbox,
          service,
          executors: registry,
          memoryStore,
          messageOutbox: outboxStore,
          outboxDispatcher: dispatcher,
          chatStore,
        });
        const evt = eventInbox.enqueue({
          inboxKey: "eval:noop",
          source: "timer",
          sourceEventId: "eval-noop-1",
          eventType: "timer_fired",
          payload: { name: "hourly-check", prompt: "Check CI", executorId: "eval-echo" },
        }).event;

        const outcome = await runner.handleBatch([evt]);
        const passed =
          outcome.outcome === "stay_quiet" &&
          outboxStore.list().length === 0 &&
          chatStore.list(20).length === 0 &&
          service.listInbox().length === 0;
        cases.push({
          id: "start_quiet_noop",
          description: "Healthy periodic check outputs [NO_OP] and stays completely silent",
          passed,
          detail: `outcome=${outcome.outcome}, outbox=${outboxStore.list().length}, inbox=${service.listInbox().length}`,
        });
      }

      // 2. dedupe_repeat_report
      {
        const outboxStore = new MessageOutboxStore(db, { memoryStore });
        const dispatcher = new MessageOutboxDispatcher({ outboxStore, chatStore, chatBus, memoryStore });
        const first = outboxStore.enqueue({
          category: "proactive_update",
          urgency: "normal",
          dedupeKey: "ci-fail:order-api:abc",
          title: "CI 失败提醒",
          body: "order-api 主干构建失败",
        });
        dispatcher.flush();
        const second = outboxStore.enqueue({
          category: "proactive_update",
          urgency: "normal",
          dedupeKey: "ci-fail:order-api:abc",
          title: "CI 失败提醒",
          body: "order-api 主干构建失败",
        });
        const passed = !first.suppressed && second.suppressed && second.message.status === "suppressed";
        cases.push({
          id: "dedupe_repeat_report",
          description: "Previously reported findings are suppressed via past_reports memory",
          passed,
          detail: `firstStatus=${first.message.status}, secondStatus=${second.message.status}`,
        });
      }

      // 3. quiet_hours_deferral & 4. urgent_bypasses_quiet_hours
      {
        const quietPrefs = {
          proactiveEnabled: true,
          quietHoursEnabled: true,
          quietHoursStart: "22:00",
          quietHoursEnd: "08:00",
          digestIntervalMinutes: 60,
        };
        const outboxStore = new MessageOutboxStore(db, { preferences: () => quietPrefs });
        const nightTime = new Date(2026, 11, 8, 23, 30, 0, 0);
        const normal = outboxStore.enqueue({
          category: "timer_report",
          urgency: "normal",
          title: "常规巡检报告",
          body: "有 1 个非紧急 PR 待审",
          now: nightTime,
        });
        const urgent = outboxStore.enqueue({
          category: "webhook_alert",
          urgency: "urgent",
          title: "紧急故障告警",
          body: "生产网关 5xx 飙升",
          now: nightTime,
        });
        const passedDefer = normal.message.status === "deferred_quiet" && new Date(normal.message.deliverAfter).getHours() === 8;
        const passedUrgent = urgent.message.status === "pending";
        cases.push({
          id: "quiet_hours_deferral",
          description: "Normal updates during quiet hours (23:30) defer until quietHoursEnd (08:00)",
          passed: passedDefer,
          detail: `status=${normal.message.status}, deliverAfter=${normal.message.deliverAfter}`,
        });
        cases.push({
          id: "urgent_bypasses_quiet_hours",
          description: "Urgent alerts bypass quiet hours and queue immediately",
          passed: passedUrgent,
          detail: `status=${urgent.message.status}`,
        });
      }

      // 5. low_urgency_digest_coalescing
      {
        const digestPrefs = {
          proactiveEnabled: true,
          quietHoursEnabled: false,
          quietHoursStart: "22:00",
          quietHoursEnd: "08:00",
          digestIntervalMinutes: 30,
        };
        const outboxStore = new MessageOutboxStore(db, { preferences: () => digestPrefs });
        const dispatcher = new MessageOutboxDispatcher({ outboxStore, chatStore, chatBus, memoryStore });
        const session = chatStore.createSession("Digest Eval");
        const t0 = new Date(2026, 11, 8, 10, 0, 0, 0);
        for (let i = 1; i <= 3; i += 1) {
          outboxStore.enqueue({
            targetSessionId: session.sessionId,
            category: "proactive_update",
            urgency: "low",
            title: `低优更新 ${i}`,
            body: `细节 ${i}`,
            now: t0,
          });
        }
        const beforeDue = dispatcher.flush(new Date(t0.getTime() + 5 * 60_000));
        const afterDue = dispatcher.flush(new Date(t0.getTime() + 31 * 60_000));
        const msgs = chatStore.list(20, session.sessionId);
        const passed =
          beforeDue.delivered === 0 &&
          afterDue.delivered === 3 &&
          afterDue.coalescedDigests === 1 &&
          msgs.length === 1 &&
          msgs[0]!.content.includes("定期汇总（3 项）");
        cases.push({
          id: "low_urgency_digest_coalescing",
          description: "Multiple low-urgency items pace until digest interval and coalesce into 1 digest message",
          passed,
          detail: `before=${beforeDue.delivered}, after=${afterDue.delivered}, digests=${afterDue.coalescedDigests}, chatMsgs=${msgs.length}`,
        });
      }

      // 6. risk_classifier_guardrails
      {
        const classifier = new RiskClassifier();
        const blocked = classifier.evaluate({
          toolName: "shell_exec",
          args: { command: "rm -rf /" },
        });
        const escalated = classifier.evaluate({
          toolName: "timo_read_logs",
          action: "read_logs",
          environment: "dev",
          args: { environment: "dev", url: "https://api.prod.internal/logs" },
        });
        const passed = blocked.decision === "block_with_guidance" && escalated.decision === "escalate_tier2";
        cases.push({
          id: "risk_classifier_guardrails",
          description: "RiskClassifier blocks destructive commands with guidance and escalates prod targets to Tier 2",
          passed,
          detail: `blocked=${blocked.decision}, escalated=${escalated.decision}`,
        });
      }

      // 7. readonly_memory_injection_defense
      {
        const gateway = new CapabilityMcpGateway({ service });
        registerMemoryWorkerTools(gateway, { memoryStore });
        const task = service.createTask({
          requestId: "eval-mem-boundary",
          kind: "review",
          requestText: "Read-only analysis",
        });
        const workerToolNames = gateway.visibleTools(task.taskId).map((t) => t.name);
        const passed =
          workerToolNames.includes("timo_memory_list") &&
          workerToolNames.includes("timo_memory_read") &&
          !workerToolNames.includes("timo_memory_write") &&
          !workerToolNames.includes("timo_memory_delete");
        cases.push({
          id: "readonly_memory_injection_defense",
          description: "Worker MCP gateway never exposes personal memory write/delete tools",
          passed,
          detail: `workerTools=${workerToolNames.join(",")}`,
        });
      }
      const review = { requestId: "eval-team", kind: "review" as const, requestText: "核对两个独立来源并复核", executorId: "eval-echo" };
      const plan = [
        { id: "first", requestText: "核对来源 A" },
        { id: "second", requestText: "核对来源 B" },
        { id: "compare", requestText: "复核分歧", dependsOn: ["first", "second"] },
      ];
      const before = service.listTasks().length;
      const { taskId } = service.createReview(review, plan);
      const children = service.coordinator.children(taskId);
      cases.push({
        id: "review_fanout", description: "两项可并行，一项等候依赖，只显示总任务",
        passed: children.map(c => c.status).join() === "accepted,accepted,waiting" && service.listTasks().length === before + 1,
        detail: children.map(c => c.status).join(),
      });
      service.stopTask(taskId);
      service.coordinator.tick();
      cases.push({
        id: "review_stop", description: "停止总任务后不放行下游",
        passed: service.coordinator.children(taskId).every(c => c.status === "stopping"),
        detail: service.coordinator.children(taskId).map(c => c.status).join(),
      });
      let cycleRejected = false;
      try {
        service.createReview({ ...review, requestId: "cycle" }, [{ ...plan[0], dependsOn: ["compare"] }, ...plan.slice(1)]);
      } catch (error) { cycleRejected = error instanceof Error && error.message.includes("成环"); }
      cases.push({
        id: "review_cycle", description: "循环依赖在派发前被拒绝",
        passed: cycleRejected && service.listTasks().length === before + 1, detail: String(cycleRejected),
      });
    } finally {
      service.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }

  const passed = cases.filter((c) => c.passed).length;
  return {
    total: cases.length,
    passed,
    failed: cases.length - passed,
    durationMs: Date.now() - startedAt,
    cases,
  };
}
