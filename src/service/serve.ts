import { join } from "node:path";
import { closeSync, openSync, writeSync } from "node:fs";
import { constants } from "node:fs";
import type { ServiceConfig, T3RuntimeConfig } from "../config.js";
import { defaultConfig, resolveHttpPort } from "../config.js";
import { ensureHome, resolveHome } from "../home.js";
import { loadPolicyFile, resolveT3Config, SettingsStore } from "../settings.js";
import { TaskService } from "./task-service.js";
import { TaskStore, isTerminal } from "../store/tasks.js";
import { ArtifactStore } from "../store/artifacts.js";
import { TaskRunner } from "./runner.js";
import { createMcpT3Client } from "../adapters/t3.js";
import { ExecutorRegistry } from "../adapters/execution.js";
import { PiAdapter } from "../adapters/pi.js";
import { QwenCodeAdapter } from "../adapters/qwen-code.js";
import { CodexAdapter } from "../adapters/codex.js";
import { OpenCodeAdapter } from "../adapters/opencode.js";
import { T3ExecutionAdapter } from "../adapters/t3-adapter.js";
import { WorkspaceManager } from "../workspace/manager.js";
import { RunStreamStore } from "../workspace/run-stream.js";
import { ChatStore, ChatStreamBus } from "../store/chat.js";
import { AttachmentStore } from "../store/attachments.js";
import { MainChatRunner } from "./chat-runner.js";
import { SkillRegistry } from "../skills/registry.js";
import { CapabilityMcpGateway } from "../gateway/mcp-gateway.js";
import { CapabilityInventory } from "../capabilities/inventory.js";
import { registerChiefTools } from "../gateway/chief-tools.js";
import {
  createPlatformMrVerifier,
  reconcileMrOperation,
  registerMemoryWorkerTools,
  registerPlatformTools,
  registerWorkspaceTools,
  resolveMrOperation,
} from "../gateway/tools.js";
import { MemoryStore } from "../memory/store.js";
import { MemoryDreamer } from "../memory/dreamer.js";
import { EventInboxStore } from "../always-on/event-inbox.js";
import { TimerScheduler, TimerStore } from "../always-on/timers.js";
import { MessageOutboxDispatcher, MessageOutboxStore } from "../always-on/message-outbox.js";
import {
  DesktopNotificationChannel,
  NotificationChannelHub,
  NotificationDeliveryStore,
  WebhookNotificationChannel,
} from "../always-on/notification-channels.js";
import { ProactiveEventRunner } from "../always-on/proactive-runner.js";
import { DeferredCallStore } from "../auth/deferred.js";
import { RiskClassifier } from "../auth/risk-classifier.js";
import { DynamicPlatformAdapter, EnterpriseGitPlatformAdapter, resolveEnterpriseGitConnection } from "../platform/adapter.js";
import { acquireServiceLock, ServiceUnavailableError } from "../ipc.js";
import { Router, newSessionToken, startListener, type RunningListener } from "../http/server.js";
import { registerWeb, resolveWebDir } from "../http/web.js";
import { registerApi } from "../http/routes.js";
import { runStorageMaintenance } from "../store/retention.js";
import { LocalSandboxProvider, SandboxPool } from "../sandbox/provider.js";

/**
 * Foreground task service. Data lives under TIMO_HOME. Two listeners share one
 * router: the Unix socket for the local CLI (trusted by file mode 0600) and,
 * optionally, a loopback port for the Web console that requires a session token.
 */
export async function serve(): Promise<void> {
  const env = process.env;
  const httpPort = resolveHttpPort(env);
  const home = resolveHome(env);
  ensureHome(home);
  const config: ServiceConfig = defaultConfig(env, home);
  const t3: T3RuntimeConfig | null = resolveT3Config(env, home);
  // A missing or broken policy.json falls back to the safe defaults.
  const policy = loadPolicyFile(home);

  // Claim the single-instance lock before binding anything.
  const lock = acquireServiceLock(config.socketPath);

  const { service, db, bus, writer } = TaskService.open(config, { policy });
  const logFd = openSync(`${home}/service.log`, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
  const log = (line: string) => {
    const text = `${new Date().toISOString()} ${line}\n`;
    process.stderr.write(text);
    writeSync(logFd, text);
  };
  log(`timo serve: home=${home} t3=${t3 ? "configured" : "unconfigured"}`);

  const store = new TaskStore(db);
  const artifacts = ArtifactStore.create(home);
  const workspaces = new WorkspaceManager({
    home: join(home, "workspaces"),
    defaultMode: "branch",
    isTaskActive: (id) => {
      const row = store.get(id);
      return Boolean(row && !isTerminal(row.status));
    },
  });
  bus.on("*", (event) => {
    if (event.type === "task_completed" || event.type === "task_failed" || event.type === "task_stopped") {
      workspaces.releaseLease(event.taskId);
    }
  });
  const runStreams = new RunStreamStore(home);
  const chatStore = new ChatStore(db);
  chatStore.settleOrphanedStreaming();
  const chatBus = new ChatStreamBus();
  // Forward meaningful live worker progress to Main Chat so embedded Task Cards
  // update in real time with a single clean status line (never raw token spam).
  runStreams.subscribeAll((event) => {
    if (event.type === "text_delta" || event.summary.trim() === "") return;
    chatBus.publish({
      event: "task_progress",
      data: { taskId: event.taskId, runId: event.runId, type: event.type, summary: event.summary, at: event.at },
    });
    const step = service.coordinator.stepInfoOf(event.taskId);
    if (step) {
      chatBus.publish({
        event: "task_progress",
        data: {
          taskId: step.parentId,
          runId: event.runId,
          type: event.type,
          summary: `[${step.stepId}] ${event.summary}`,
          at: event.at,
        },
      });
    }
  });
  const executors = new ExecutorRegistry();
  // Register the 4 resident native CLI agents: pi, qwen-code, codex, opencode (+ optional t3).
  executors.register(new PiAdapter());
  executors.register(new QwenCodeAdapter());
  executors.register(new CodexAdapter());
  executors.register(new OpenCodeAdapter());
  if (t3) {
    executors.register(new T3ExecutionAdapter({ clientFactory: () => Promise.resolve(createMcpT3Client(t3)) }));
  }
  const probed = await executors.probeAll();
  log(`executors probed: ${probed.map((e) => `${e.id}=${e.available ? "ready" : "unavailable"}`).join(", ")}`);

  const sandboxPool = new SandboxPool();
  sandboxPool.register(new LocalSandboxProvider(executors));
  await sandboxPool.probeAll();

  // Workspace, assistant, knowledge base, unified skills & isolated credentials store.
  const settingsStore = new SettingsStore(home, env);
  const skillRegistry = new SkillRegistry(home, env);
  const attachments = new AttachmentStore(home);

  // Always-on primitives: layered memory, dreamer, durable event inbox, timers,
  // message outbox, deferred tool calls, and risk classifier.
  const memoryStore = new MemoryStore(home, db);
  const memoryDreamer = new MemoryDreamer({ memoryStore, taskStore: store, db });
  const eventInbox = new EventInboxStore(db);
  service.attachEventInbox(eventInbox);
  const timerStore = new TimerStore(db);
  const notificationDeliveryStore = new NotificationDeliveryStore(db);
  const externalChannels = new NotificationChannelHub(
    [
      new WebhookNotificationChannel(settingsStore),
      new DesktopNotificationChannel(settingsStore),
    ],
    (error) => log(`external notification: ${error instanceof Error ? error.message : String(error)}`),
    notificationDeliveryStore,
  );
  const messageOutbox = new MessageOutboxStore(db, { settingsStore, memoryStore });
  const outboxDispatcher = new MessageOutboxDispatcher({
    outboxStore: messageOutbox,
    chatStore,
    chatBus,
    memoryStore,
    externalChannels,
    onError: (error) => log(`outbox dispatcher: ${String(error)}`),
  });
  bus.on("*", (event) => {
    if (settingsStore.load().notifications?.proactiveEnabled === false) return;
    if (service.coordinator.parentOf(event.taskId)) return;
    const payload = (event.payload ?? {}) as { waitingReason?: string; detail?: string };
    if (event.type === "task_failed") {
      const task = store.get(event.taskId);
      const title = task?.titleOverride?.trim() || "任务执行失败 · 待你处理";
      const detail = typeof payload.detail === "string" && payload.detail.trim() ? payload.detail.trim() : "任务执行失败，请查看详情处理。";
      void externalChannels.dispatch({
        deliveryKey: `event:${event.eventId}`,
        title,
        body: detail.slice(0, 180),
        category: "human_attention",
        urgency: "urgent",
        taskId: event.taskId,
        sentAt: event.createdAt,
      });
    } else if (
      event.type === "task_waiting" &&
      (payload.waitingReason === "authorization" ||
        payload.waitingReason === "clarification" ||
        payload.waitingReason === "effect_unknown")
    ) {
      const label =
        payload.waitingReason === "authorization"
          ? "需要你的授权确认"
          : payload.waitingReason === "clarification"
            ? "需要你补充信息"
            : "外部操作结果未知，待你核查";
      void externalChannels.dispatch({
        deliveryKey: `event:${event.eventId}`,
        title: `Timo 待你处理 · ${label}`,
        body: typeof payload.detail === "string" && payload.detail.trim() ? payload.detail.trim().slice(0, 180) : label,
        category: "human_attention",
        urgency: "urgent",
        taskId: event.taskId,
        sentAt: event.createdAt,
      });
    }
  });
  const deferredCalls = new DeferredCallStore(db);
  const riskClassifier = new RiskClassifier();

  // Local Capability MCP Gateway (Step 4.1 + 4.2): holds platform credentials
  // strictly inside the gateway process, never exposed to Worker subprocesses.
  const platform = new DynamicPlatformAdapter((repo) => {
    const conn = resolveEnterpriseGitConnection(settingsStore.load(), repo);
    if (conn) {
      return new EnterpriseGitPlatformAdapter({
        baseUrl: conn.baseUrl,
        apiPath: conn.apiPath,
        authHeader: conn.authHeader,
        credentialKey: conn.credentialKey,
      });
    }
    return null;
  });
  const mcpPort = Number(env.TIMO_MCP_PORT);
  const mcpGateway = new CapabilityMcpGateway({
    service,
    port: Number.isInteger(mcpPort) && mcpPort > 0 ? mcpPort : 0,
    credentialsProvider: () => settingsStore.resolveGatewayCredentials(),
    deferredCalls,
    riskClassifier,
    onError: (error) => log(`mcp gateway: ${String(error)}`),
  });
  registerPlatformTools(mcpGateway, { store, service, platform });
  registerWorkspaceTools(mcpGateway, { settingsStore, workspaces });
  registerMemoryWorkerTools(mcpGateway, { memoryStore });
  const mcpBound = await mcpGateway.start();
  log(`capability mcp gateway listening on http://${mcpBound.host}:${mcpBound.port}/mcp/:taskId/:generation/:nonce`);

  const capabilities = new CapabilityInventory({ settingsStore, skillRegistry, executors, gateway: mcpGateway, policy: service.standingPolicy });
  const chatRunner = new MainChatRunner({
    capabilities,
    home,
    chatStore,
    chatBus,
    service,
    executors,
    settingsStore,
    skillRegistry,
    attachments,
    mcpGateway,
    memoryStore,
    eventInbox,
    log,
  });

  const proactiveRunner = new ProactiveEventRunner({
    home,
    eventInbox,
    service,
    executors,
    settingsStore,
    memoryStore,
    memoryDreamer,
    messageOutbox,
    outboxDispatcher,
    chatStore,
    mcpGateway,
    log,
  });
  const timerScheduler = new TimerScheduler({
    timerStore,
    eventInbox,
    onFired: () => proactiveRunner.wake(),
    onError: (error) => log(`timer scheduler: ${String(error)}`),
  });

  const runner = new TaskRunner({
    attachments,
    store,
    service,
    artifacts,
    writer,
    bus,
    t3,
    clientFactory: (clientConfig) => Promise.resolve(createMcpT3Client(clientConfig)),
    pollIntervalMs: config.pollIntervalMs,
    waitTimeoutMs: config.waitTimeoutMs,
    runDeadlineMs: config.runDeadlineMs,
    runStreams,
    executors,
    workspaces,
    verifiers: service.verifiers,
    mcpGateway,
    platformVerifier: createPlatformMrVerifier({ store, service, platform, credentials: settingsStore.resolveGatewayCredentials() }),
    enableWatchdogTriage: true,
    settingsStore,
    skillRegistry,
    memoryStore,
    deferredCalls,
    log,
  });

  const handoffTask = (taskId: string, input: { executorId: string; model?: string; reason?: string }) => {
    executors.require(input.executorId);
    return service.handoffTask(taskId, {
      toExecutor: input.executorId,
      model: input.model,
      reason: input.reason,
      workspaces,
      mcpGateway,
      interruptActive: (id) => runner.interruptTask(id),
    });
  };
  const retryTask = async (taskId: string, input: { executorId?: string; model?: string }) => {
    service.assertRetryAllowed(taskId);
    const view = store.view(taskId)!;
    if (workspaces.load(taskId, view.execution?.generation ?? 1)) {
      const result = await handoffTask(taskId, {
        executorId: input.executorId ?? view.task.executorId ?? "qwen-code", model: input.model,
        reason: "按用户要求保留已有成果继续尝试",
      });
      return { taskId, status: "waiting", generation: result.toGeneration };
    }
    return service.retryTask(taskId, input);
  };
  registerChiefTools(mcpGateway, {
    capabilities,
    service,
    // Task cards delegated by a session's Chief-of-Staff turn land in that same
    // session; the nonce is bound to the session when the turn starts.
    settingsStore,
    skillRegistry,
    chatStore,
    chatBus,
    runStreams,
    memoryStore,
    memoryDreamer,
    timerStore,
    messageOutbox,
    handoff: handoffTask,
    retry: retryTask,
  });
  log(`chief-of-staff mcp tools mounted: ${mcpGateway.listChiefToolNames().join(", ")}`);

  const startedAt = new Date().toISOString();
  const apiDeps = {
    capabilities,
    service,
    ledger: writer.ledger,
    bus,
    startedAt,
    t3Configured: t3 !== null,
    executors,
    sandboxPool,
    runStreams,
    settingsStore,
    skillRegistry,
    workspaces,
    mcpGateway,
    chatStore,
    attachments,
    chatBus,
    chatRunner,
    memoryStore,
    memoryDreamer,
    eventInbox,
    timerStore,
    messageOutbox,
    outboxDispatcher,
    externalChannels,
    notificationDeliveryStore,
    proactiveRunner,
    interruptActive: (id: string) => runner.interruptTask(id),
    steer: (taskId: string, message: string) => runner.steerTask(taskId, message),
    reconcileOperation: (operationId: string) =>
      reconcileMrOperation(operationId, { store, service, platform, credentials: settingsStore.resolveGatewayCredentials() }),
    resolveOperation: (
      operationId: string,
      input: { resolution: "confirmed_exists" | "confirmed_absent"; mrId?: string; url?: string; headSha?: string; reason?: string },
    ) => resolveMrOperation(operationId, input, { store, service }),
    handoff: handoffTask,
    retry: retryTask,
  };

  const router = new Router();
  registerApi(router, apiDeps);

  const listeners: RunningListener[] = [];
  try {
    listeners.push(await startListener({ router, target: { socketPath: config.socketPath }, onError: (error) => log(`unix socket: ${String(error)}`) }));
    log(`listening on unix socket ${config.socketPath}`);

    if (httpPort > 0) {
      const token = env.TIMO_SESSION_TOKEN?.trim() || newSessionToken();
      const webDir = resolveWebDir(home);
      const webRouter = new Router();
      registerApi(webRouter, apiDeps);
      registerWeb(webRouter, webDir, token);
      const loopback = await startListener({
        router: webRouter,
        target: { host: "127.0.0.1", port: httpPort },
        token,
        maxBodyBytes: 24 * 1024 * 1024,
        onError: (error) => log(`loopback: ${String(error)}`),
      });
      listeners.push(loopback);
      // The token goes to the log for the operator, never into the task database.
      log(`loopback http://127.0.0.1:${loopback.port} session token ${token}`);
      // The bundle URL carries the token once; the page stores it as a cookie.
      log(`web http://127.0.0.1:${loopback.port}/?token=${token}`);
      if (webDir) log(`web bundle served from ${webDir}`);
      else log("web bundle not found; run `npm run build:web` to build it");
      if (env.TIMO_SESSION_TOKEN) log("session token taken from TIMO_SESSION_TOKEN");
    }
  } catch (error) {
    await mcpGateway.close().catch(() => undefined);
    for (const listener of listeners.reverse()) await listener.close().catch(() => undefined);
    service.close();
    lock.release();
    throw error instanceof ServiceUnavailableError ? error : new ServiceUnavailableError(String(error));
  }

  runner.start();
  chatRunner.recoverPendingTurns();
  timerScheduler.start();
  proactiveRunner.start();
  outboxDispatcher.start();

  const runMaintenance = () => {
    try {
      const report = runStorageMaintenance({ home, db });
      if (report.removedRunDirs > 0 || report.trimmedServiceLog || report.prunedInboxEvents > 0 || report.prunedOutboxMessages > 0) {
        log(
          `storage maintenance: runs=${report.removedRunDirs} trimmedLog=${report.trimmedServiceLog} inbox=${report.prunedInboxEvents} outbox=${report.prunedOutboxMessages}`,
        );
      }
    } catch (error) {
      log(`storage maintenance failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const initialMaintenanceTimer = setTimeout(runMaintenance, 60_000);
  initialMaintenanceTimer.unref?.();
  const periodicMaintenanceTimer = setInterval(runMaintenance, 6 * 60 * 60 * 1000);
  periodicMaintenanceTimer.unref?.();

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) {
      log(`received second ${signal}, forcing immediate exit`);
      try { lock.release(); } catch { /* ignore */ }
      process.exit(130);
    }
    closing = true;
    log(`received ${signal}, stopping (press Ctrl+C again to force exit)`);
    const forceTimer = setTimeout(() => {
      log("shutdown timed out after 9s, forcing exit");
      try { lock.release(); } catch { /* ignore */ }
      process.exit(130);
    }, 9_000);
    forceTimer.unref?.();

    const withTimeout = <T>(promise: Promise<T>, ms: number) =>
      Promise.race([promise.catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, ms))]);

    timerScheduler.stop();
    clearTimeout(initialMaintenanceTimer);
    clearInterval(periodicMaintenanceTimer);
    outboxDispatcher.stop();
    await Promise.allSettled([
      withTimeout(proactiveRunner.stop(1_500), 1_800),
      withTimeout(chatRunner.shutdown(), 1_500),
      withTimeout(runner.stop(4_500), 4_800),
    ]);
    await withTimeout(mcpGateway.close(), 500);
    for (const listener of listeners.reverse()) {
      await withTimeout(listener.close(), 500);
    }
    clearTimeout(forceTimer);
    try { lock.release(); } catch { /* ignore */ }
    try { service.close(); } catch { /* ignore */ }
    try { closeSync(logFd); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await new Promise<void>(() => undefined);
}
