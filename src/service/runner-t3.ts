import { T3Error, type T3Client } from "../adapters/t3.js";
import type { T3RuntimeConfig } from "../config.js";
import type { TransitionWriter } from "../events/writer.js";
import { DEFAULT_RETRY_POLICY, failureFingerprint, RetryTracker, type RetryPolicy } from "../adapters/retry.js";
import { isTerminal, type TaskStore, type WaitingReason } from "../store/tasks.js";
import { toIso } from "../util.js";
import { extractJsonObject } from "./runner-prompts.js";
import type { TaskService } from "./task-service.js";

export interface RunnerT3Deps {
  store: TaskStore;
  service: TaskService;
  writer: TransitionWriter;
  t3: T3RuntimeConfig | null;
  waitTimeoutMs: number;
  retryPolicy?: RetryPolicy;
  clientFactory: (config: T3RuntimeConfig) => Promise<T3Client>;
  log: (line: string) => void;
  markWaiting: (taskId: string, reason: WaitingReason, detail: string) => void;
  commitFailure: (taskId: string, input: { reason: string; detail: string }) => void;
}

export async function connectT3Client(
  clientFactory: (config: T3RuntimeConfig) => Promise<T3Client>,
  t3: T3RuntimeConfig,
): Promise<T3Client> {
  try {
    return await clientFactory(t3);
  } catch (error) {
    throw error instanceof T3Error ? error : new T3Error("transient", error instanceof Error ? error.message : String(error));
  }
}

export async function withT3Retry<T>(
  retry: RetryTracker,
  client: T3Client | null,
  call: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: T3Error }> {
  for (;;) {
    if (!client) return { ok: false, error: new T3Error("transient", "no client") };
    try {
      const value = await call();
      retry.reset();
      return { ok: true, value };
    } catch (error) {
      const t3Error = error instanceof T3Error ? error : new T3Error("protocol", String(error));
      if (!t3Error.retryable) return { ok: false, error: t3Error };
      const decision = retry.record(failureFingerprint(t3Error));
      if (!decision.retry) return { ok: false, error: t3Error };
      await new Promise((resolve) => setTimeout(resolve, retry.delayMs()));
    }
  }
}

export async function readT3Candidate(
  store: TaskStore,
  client: T3Client,
  threadId: string,
  runId: string,
  taskId: string,
  awaitedOutput: unknown,
): Promise<{ candidate: unknown } | { candidate: undefined; reason: string }> {
  if (awaitedOutput !== undefined && awaitedOutput !== null) return { candidate: awaitedOutput };
  const retry = new RetryTracker();
  const outcome = await withT3Retry(retry, client, () => client.read({ threadId, runId }));
  if (!outcome.ok) return { candidate: undefined, reason: `read failed: ${outcome.error.message}` };
  const reading = outcome.value;
  store.setEvidence(taskId, "assistantText", reading.assistantText ?? "", toIso(new Date()));
  const parsed = extractJsonObject(reading.assistantText);
  if (parsed === undefined) return { candidate: undefined, reason: "t3 run completed without a structured JSON candidate" };
  return { candidate: parsed };
}

export async function finishRemoteT3Run(
  deps: RunnerT3Deps,
  taskId: string,
  threadId: string,
  runId: string,
  status: string,
): Promise<void> {
  const { store } = deps;
  if (store.get(taskId)?.runId !== runId) return;
  const now = toIso(new Date());
  store.upsertRunReference({
    taskId,
    executionId: store.executionFor(taskId)?.executionId ?? `${taskId}:g1`,
    threadId,
    runId,
    providerInstanceId: store.executionFor(taskId)?.providerInstanceId ?? "unknown",
    status,
    now,
  });
  deps.commitFailure(taskId, { reason: `run_${status}`, detail: `t3 run ended as ${status}` });
}

export async function finishCompletedT3Run(
  deps: RunnerT3Deps,
  taskId: string,
  threadId: string,
  runId: string,
  output: unknown,
): Promise<void> {
  const { store, service } = deps;
  const now = toIso(new Date());
  if (store.get(taskId)?.runId !== runId) return;
  const generation = store.executionFor(taskId)?.generation;
  store.upsertRunReference({
    taskId,
    executionId: store.executionFor(taskId)?.executionId ?? `${taskId}:g1`,
    threadId,
    runId,
    providerInstanceId: store.executionFor(taskId)?.providerInstanceId ?? "unknown",
    status: "completed",
    now,
  });
  const current = store.get(taskId);
  if (!current || isTerminal(current.status) || current.status === "stopping") return;
  deps.writer.commit({
    taskId,
    type: "run_observed",
    payload: { threadId, runId, runStatus: "completed" },
    options: { idempotencyKey: `observed:${runId}:completed`, now },
    project: () => {
      store.setEvidence(taskId, "hasProgress", true, now);
      store.setEvidence(taskId, "lastActivityAt", now, now);
      store.setStatus(taskId, "verifying", null, now);
    },
  });

  let client: T3Client | null = null;
  try {
    client = await connectT3Client(deps.clientFactory, deps.t3!);
    const reading = await readT3Candidate(store, client, threadId, runId, taskId, output);
    if (store.get(taskId)?.runId !== runId || store.executionFor(taskId)?.generation !== generation) return;
    if ("reason" in reading) return deps.commitFailure(taskId, { reason: reading.reason, detail: reading.reason });
    const verdict = service.acceptCandidate(taskId, reading.candidate, runId, generation);
    deps.log(`task ${taskId}: verifier ${verdict.status}`);
  } finally {
    await client?.close().catch(() => undefined);
  }
}

export async function reconcileT3Task(deps: RunnerT3Deps, taskId: string): Promise<void> {
  const { store, t3 } = deps;
  const task = store.get(taskId);
  if (task?.executorId && task.executorId !== "t3") return;
  if (!task || !task.threadId || !task.runId) return;
  if (!t3) return;
  const retry = new RetryTracker(deps.retryPolicy ?? DEFAULT_RETRY_POLICY);
  let client: T3Client | null = null;
  try {
    client = await connectT3Client(deps.clientFactory, t3);
    const outcome = await withT3Retry(retry, client, () =>
      client!.wait({ threadId: task.threadId!, runId: task.runId!, timeoutMs: deps.waitTimeoutMs }),
    );
    if (!outcome.ok) {
      if (outcome.error.kind === "auth") deps.markWaiting(taskId, "t3_auth", outcome.error.message);
      return;
    }
    if (outcome.value.timedOut) return;
    if (outcome.value.status !== "completed") {
      await finishRemoteT3Run(deps, taskId, task.threadId, task.runId, outcome.value.status);
      return;
    }
    await finishCompletedT3Run(deps, taskId, task.threadId, task.runId, outcome.value.output);
  } catch (error) {
    const t3Error = error instanceof T3Error ? error : null;
    if (t3Error?.kind === "auth") deps.markWaiting(taskId, "t3_auth", t3Error.message);
    else deps.log(`reconcile ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await client?.close().catch(() => undefined);
  }
}
