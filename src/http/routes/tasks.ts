import { resolveReviewSteps } from "../../service/review-preset.js";
import type { RunStreamEvent } from "../../adapters/execution.js";
import type { Router } from "../../http/server.js";
import { RouteError } from "../../http/server.js";
import { InvalidInputError, type TaskService } from "../../service/task-service.js";
import type { VerificationPlan } from "../../verify/pipeline.js";
import { inspectLocalFolder, resolveValidBaseRef, selectFoldersForRequest } from "../../workspace/inspect.js";
import type { RepoRequest } from "../../workspace/manager.js";
import type { RunStreamStore } from "../../workspace/run-stream.js";
import {
  asRecord,
  optionalString,
  optionalStringArray,
  parseNonNegativeInt,
  parsePositiveInt,
  requireString,
  SSE_HEADERS,
  toRouteError,
  withMappedErrors,
  type ApiDeps,
} from "./shared.js";
import { streamEvents } from "./system.js";

export function registerTaskRoutes(router: Router, deps: ApiDeps, heartbeatMs: number): void {
  router.add("GET", "/api/tasks", (context) => {
    const limit = parsePositiveInt(context.query.get("limit"), 200);
    const status = context.query.get("status") ?? undefined;
    const rawArchived = context.query.get("archived");
    const archived = rawArchived === "all" || rawArchived === "only" || rawArchived === "exclude" ? rawArchived : "exclude";
    const tasks = deps.service.listTasks(limit, status, { archived }).map((t) => {
      const live = t.status === "running" ? deps.runStreams?.latestProgress(t.taskId) : undefined;
      return live ? { ...t, activity: live.activity, liveSummary: live.summary, liveType: live.type, liveAt: live.at } : t;
    });
    return { body: { tasks } };
  });

  router.add("GET", "/api/results", () => ({ body: deps.service.unreadResults() }));

  router.add("POST", "/api/results/:id/read", (context) => {
    deps.service.markResultRead(context.params.id!);
    return { body: deps.service.unreadResults() };
  });

  router.add("POST", "/api/tasks", (context) => {
    const body = asRecord(context.body);
    const requestId = requireString(body.requestId, "requestId");
    const kind =
      body.kind === "assistant_chat"
        ? "assistant_chat"
        : body.kind === "review"
          ? "review"
          : body.kind === "repo_delivery" || Array.isArray(body.repos)
            ? "repo_delivery"
            : "sse_log";
    const executionLocation = body.executionLocation === "remote_allowed" ? "remote_allowed" : "local_only";
    if (kind !== "review" && (body.reviewPreset !== undefined || body.teamExecutors !== undefined)) {
      throw new RouteError(400, "invalid_input", "reviewPreset and teamExecutors require review");
    }
    if (body.steps !== undefined && kind !== "review" && kind !== "repo_delivery") {
      throw new RouteError(400, "invalid_input", "steps require review or repo_delivery");
    }
    if (kind === "assistant_chat" || kind === "review") {
      const userSettings = deps.settingsStore?.load();
      let repos: RepoRequest[] | undefined;
      if (kind === "review" && body.repos !== undefined) {
        if (!Array.isArray(body.repos)) {
          throw new RouteError(400, "invalid_input", "repos must be an array");
        }
        repos = body.repos.map((entry, index) => {
          if (
            !entry ||
            typeof entry !== "object" ||
            typeof (entry as { sourcePath?: unknown }).sourcePath !== "string" ||
            (entry as { sourcePath: string }).sourcePath.trim() === ""
          ) {
            throw new RouteError(400, "invalid_input", `repos[${index}].sourcePath must be a non-empty string`);
          }
          return entry as RepoRequest;
        });
      }
      const created = withMappedErrors(() =>
        deps.service.createReview(
          {
            requestId,
            kind,
            executionLocation,
            requestText: typeof body.requestText === "string" ? body.requestText : undefined,
            executorId: typeof body.executorId === "string" ? body.executorId : userSettings?.assistant.defaultExecutor,
            model: typeof body.model === "string" ? body.model : undefined,
            ...(repos ? { repos } : {}),
          },
          resolveReviewSteps(body, userSettings?.assistant.teamExecutors),
          (id) => {
            const issue = deps.capabilities?.dispatchIssue("review", id);
            if (issue) throw new InvalidInputError(issue.message);
          },
        ),
      );
      return { status: 201, body: { taskId: created.taskId, status: created.status, reused: created.reused } };
    }
    if (kind === "repo_delivery") {
      const userSettings = deps.settingsStore?.load();
      const requestText = typeof body.requestText === "string" ? body.requestText : "";
      let repos: RepoRequest[] = Array.isArray(body.repos) ? (body.repos as RepoRequest[]) : [];
      let verificationPlan = body.verificationPlan as VerificationPlan | undefined;
      if (repos.length === 0) {
        const matched = selectFoldersForRequest(requestText, userSettings?.folders ?? []);
        if (matched.length > 0) {
          repos = matched.map((f) => ({
            sourcePath: f.path,
            baseRef: resolveValidBaseRef(f.path, f.baseRef),
            name: f.name,
          }));
          if (!verificationPlan) {
            const steps = matched
              .map((f) => ({ repo: f.name, cmd: f.checkCommand || inspectLocalFolder(f.path).detectedCheckCommand }))
              .filter((s): s is { repo: string; cmd: string } => Boolean(s.cmd))
              .map((s) => ({ type: "command_check" as const, name: `verify-${s.repo}`, command: s.cmd, repo: s.repo }));
            verificationPlan = { version: "auto-workspace-v1", steps };
          }
        } else {
          if (body.steps !== undefined) {
            throw new RouteError(400, "invalid_input", "协作开发需要明确的 Git 工作区。");
          }
          const created = withMappedErrors(() =>
            deps.service.createTask({
              requestId,
              kind: "assistant_chat",
              requestText: requestText || undefined,
              executorId: typeof body.executorId === "string" ? body.executorId : userSettings?.assistant.defaultExecutor,
              model: typeof body.model === "string" ? body.model : undefined,
            }),
          );
          return { status: 201, body: { taskId: created.taskId, status: created.status, reused: created.reused } };
        }
      }
      const created = withMappedErrors(() =>
        deps.service.createDelivery(
          {
            requestId,
            kind: "repo_delivery",
            executionLocation,
            requestText: requestText || undefined,
            executorId: typeof body.executorId === "string" ? body.executorId : userSettings?.assistant.defaultExecutor,
            model: typeof body.model === "string" ? body.model : undefined,
            repos,
            verificationPlan,
            maxRepairRounds:
              typeof body.maxRepairRounds === "number" ? body.maxRepairRounds : userSettings?.assistant.defaultMaxRepairRounds,
          },
          body.steps,
        ),
      );
      return { status: 201, body: { taskId: created.taskId, status: created.status, reused: created.reused } };
    }
    const rawLog = body.log;
    if (typeof rawLog !== "string") throw new RouteError(400, "invalid_input", "log (base64) is required");
    const bytes = Uint8Array.from(Buffer.from(rawLog, "base64"));
    const created = withMappedErrors(() =>
      deps.service.createTask({
        requestId,
        log: bytes,
        requestText: typeof body.requestText === "string" ? body.requestText : undefined,
        executorId: typeof body.executorId === "string" ? body.executorId : undefined,
      }),
    );
    return { status: 201, body: { taskId: created.taskId, status: created.status, reused: created.reused } };
  });

  router.add("POST", "/api/tasks/:id/answer", (context) => {
    const body = asRecord(context.body);
    return {
      body: withMappedErrors(() =>
        deps.service.answerCoordinator(
          context.params.id!,
          requireString(body.questionId, "questionId"),
          requireString(body.answer, "answer"),
        ),
      ),
    };
  });

  router.add("POST", "/api/tasks/:id/retry-steps", (context) => {
    const body = asRecord(context.body);
    const stepId = optionalString(body.stepId);
    return {
      status: 202,
      body: withMappedErrors(() => deps.service.retryCoordinatedSteps(context.params.id!, stepId)),
    };
  });

  router.add("GET", "/api/tasks/:id", (context) => {
    const taskId = context.params.id!;
    return { body: withMappedErrors(() => deps.service.getTask(taskId)) };
  });

  router.add("PATCH", "/api/tasks/:id", (context) => {
    const taskId = context.params.id!;
    const body = asRecord(context.body);
    const patch: { title?: string | null; archived?: boolean } = {};
    if ("title" in body) {
      if (body.title !== null && typeof body.title !== "string") {
        throw new RouteError(400, "invalid_input", "title must be a string or null");
      }
      patch.title = body.title;
    }
    if ("archived" in body) {
      if (typeof body.archived !== "boolean") {
        throw new RouteError(400, "invalid_input", "archived must be a boolean");
      }
      patch.archived = body.archived;
    }
    return { body: withMappedErrors(() => deps.service.updateTask(taskId, patch)) };
  });

  router.add("DELETE", "/api/tasks/:id", async (context) => {
    const taskId = context.params.id!;
    const body = asRecord(context.body);
    const force = context.query.get("force") === "1" || context.query.get("force") === "true" || body.force === true;
    try {
      const result = await deps.service.deleteTask(taskId, {
        force,
        workspaces: deps.workspaces,
        runStreams: deps.runStreams,
        mcpGateway: deps.mcpGateway,
        interruptActive: deps.interruptActive,
      });
      return { body: result };
    } catch (error) {
      throw toRouteError(error);
    }
  });

  router.add("GET", "/api/tasks/:id/events", (context) => {
    const taskId = context.params.id!;
    const afterSeq = parseNonNegativeInt(context.query.get("afterSeq"), 0);
    const wantsJson = context.query.get("format") === "json" || !context.accept.includes("text/event-stream");
    if (wantsJson) {
      const limit = parsePositiveInt(context.query.get("limit"), 500);
      return { body: { events: deps.ledger.forTask(taskId, afterSeq, limit) } };
    }
    return {
      stream: async (res, signal) => {
        await streamEvents(deps, res, signal, { afterSeq, heartbeatMs, filter: (event) => event.taskId === taskId });
      },
    };
  });

  router.add("POST", "/api/tasks/:id/amend", (context) => {
    const taskId = context.params.id!;
    const body = asRecord(context.body);
    const expected = body.expectedBriefVersion;
    if (typeof expected !== "number" || !Number.isInteger(expected)) {
      throw new RouteError(400, "invalid_input", "expectedBriefVersion (integer) is required");
    }
    const result = withMappedErrors(() =>
      deps.service.amendTask(taskId, {
        expectedBriefVersion: expected,
        goal: optionalString(body.goal),
        must: optionalStringArray(body.must),
        mustNot: optionalStringArray(body.mustNot),
        evidence: optionalStringArray(body.evidence),
        requestText: optionalString(body.requestText),
      }),
    );
    return { body: { taskId, briefVersion: result.briefVersion } };
  });

  router.add("POST", "/api/tasks/:id/stop", (context) => {
    const taskId = context.params.id!;
    const body = asRecord(context.body);
    const result = withMappedErrors(() => deps.service.stopTask(taskId, { reason: optionalString(body.reason) }));
    return { status: 202, body: { taskId, status: result.status } };
  });

  router.add("POST", "/api/tasks/:id/retry", async (context) => {
    const taskId = context.params.id!;
    const body = asRecord(context.body);
    let result;
    try {
      result = await (deps.retry ?? ((id, input) => Promise.resolve(deps.service.retryTask(id, input))))(taskId, {
        executorId: optionalString(body.executorId),
        model: optionalString(body.model),
      });
    } catch (error) {
      throw toRouteError(error);
    }
    return { status: 202, body: result };
  });

  router.add("GET", "/api/inbox", () => ({
    body: { items: deps.service.listInbox() },
  }));

  router.add("POST", "/api/inbox/:taskId/:decisionKey/dismiss", (context) => {
    const taskId = context.params.taskId!;
    const rawKey = context.params.decisionKey!;
    if (rawKey !== "decision_required" && rawKey !== "delivery_verified" && rawKey !== "task_blocked_final") {
      throw new RouteError(400, "invalid_input", `unknown decisionKey: ${rawKey}`);
    }
    return { body: withMappedErrors(() => deps.service.dismissInboxItem(taskId, rawKey)) };
  });

  router.add("POST", "/api/tasks/:id/authorize", (context) => {
    const taskId = context.params.id!;
    const body = asRecord(context.body);
    const action = requireString(body.action, "action");
    const result = withMappedErrors(() =>
      deps.service.requestAuthorization(taskId, {
        action,
        environment: optionalString(body.environment) ?? null,
        resource: optionalString(body.resource) ?? null,
      }),
    );
    return { body: { taskId, ...result } };
  });

  router.add("POST", "/api/tasks/:id/authorize/resolve", (context) => {
    const taskId = context.params.id!;
    const body = asRecord(context.body);
    const action = requireString(body.action, "action");
    const approved = body.approved;
    if (typeof approved !== "boolean") throw new RouteError(400, "invalid_input", "approved (boolean) is required");
    const result = withMappedErrors(() =>
      deps.service.resolveAuthorization(taskId, { action, approved, reason: optionalString(body.reason) }),
    );
    return { body: { taskId, ...result } };
  });

  router.add("GET", "/api/tasks/:id/proposals", (context) => {
    const taskId = context.params.id!;
    return { body: { proposals: withMappedErrors(() => deps.service.listProposals(taskId)) } };
  });

  router.add("POST", "/api/tasks/:id/proposals", (context) => {
    const taskId = context.params.id!;
    const body = asRecord(context.body);
    const kind = body.kind === "grant" ? "grant" : "brief";
    let diff = Array.isArray(body.diff)
      ? body.diff.filter(
          (item): item is { field: string; before: string; after: string } =>
            !!item && typeof item === "object" && typeof (item as { field?: unknown }).field === "string",
        )
      : [];
    let briefPayload = body.brief;
    if (kind === "brief" && !briefPayload && typeof body.goal === "string" && body.goal.trim() !== "") {
      const current = withMappedErrors(() => deps.service.getBrief(taskId));
      const nextGoal = body.goal.trim();
      briefPayload = { ...current, goal: nextGoal };
      if (diff.length === 0) diff = [{ field: "goal", before: current.goal, after: nextGoal }];
    }
    const change = {
      kind,
      diff,
      ...(kind === "brief" && briefPayload ? { brief: briefPayload } : {}),
      ...(kind === "grant" && Array.isArray(body.grants) ? { grants: body.grants } : {}),
    } as Parameters<TaskService["proposeChange"]>[1]["change"];
    const proposal = withMappedErrors(() =>
      deps.service.proposeChange(taskId, { change, reason: optionalString(body.reason) ?? "proposed change" }),
    );
    return { status: 201, body: proposal };
  });

  router.add("POST", "/api/proposals/:pid/confirm", (context) => {
    return { body: withMappedErrors(() => deps.service.confirmProposal(context.params.pid!)) };
  });

  router.add("POST", "/api/proposals/:pid/cancel", (context) => {
    return { body: withMappedErrors(() => deps.service.cancelProposal(context.params.pid!)) };
  });

  router.add("GET", "/api/tasks/:id/runs", (context) => {
    const taskId = context.params.id!;
    withMappedErrors(() => deps.service.getTask(taskId));
    return { body: { taskId, runs: deps.runStreams?.listRuns(taskId) ?? [] } };
  });

  router.add("GET", "/api/tasks/:id/runs/:runId/stream", (context) => {
    const taskId = context.params.id!;
    const runId = context.params.runId!;
    const afterSeq = parseNonNegativeInt(context.query.get("afterSeq"), 0);
    const wantsJson = context.query.get("format") === "json" || !context.accept.includes("text/event-stream");
    if (wantsJson) {
      return { body: { taskId, runId, events: deps.runStreams?.read(taskId, runId, afterSeq) ?? [] } };
    }
    return {
      stream: async (res, signal) => {
        await streamRunEvents(deps.runStreams, res, signal, { taskId, runId, afterSeq, heartbeatMs });
      },
    };
  });

  router.add("POST", "/api/tasks/:id/steer", async (context) => {
    const taskId = context.params.id!;
    withMappedErrors(() => deps.service.getTask(taskId));
    const body = asRecord(context.body);
    const message = requireString(body.message, "message");
    if (!deps.steer) {
      return { body: { taskId, accepted: false, runId: null, reason: "steering is not enabled on this server" } };
    }
    const result = await deps.steer(taskId, message);
    return { body: { taskId, ...result } };
  });

  router.add("POST", "/api/operations/:opId/reconcile", async (context) => {
    if (!deps.reconcileOperation) {
      throw new RouteError(501, "unsupported", "operation reconciliation is not configured");
    }
    const opId = context.params.opId!;
    try {
      const result = await deps.reconcileOperation(opId);
      return { body: result };
    } catch (error) {
      throw toRouteError(error);
    }
  });

  router.add("POST", "/api/operations/:opId/resolve", (context) => {
    if (!deps.resolveOperation) {
      throw new RouteError(501, "unsupported", "operation resolution is not configured");
    }
    const opId = context.params.opId!;
    const body = asRecord(context.body);
    const resolution = body.resolution === "confirmed_exists" || body.resolution === "confirmed_absent" ? body.resolution : null;
    if (!resolution) {
      throw new RouteError(400, "invalid_input", "resolution must be confirmed_exists or confirmed_absent");
    }
    return {
      body: withMappedErrors(() =>
        deps.resolveOperation!(opId, {
          resolution,
          mrId: optionalString(body.mrId),
          url: optionalString(body.url),
          headSha: optionalString(body.headSha),
          reason: optionalString(body.reason),
        }),
      ),
    };
  });

  router.add("POST", "/api/tasks/:id/handoff", async (context) => {
    if (!deps.handoff) {
      throw new RouteError(501, "unsupported", "executor handoff is not configured");
    }
    const taskId = context.params.id!;
    const body = asRecord(context.body);
    const executorId = requireString(body.executorId, "executorId");
    try {
      const result = await deps.handoff(taskId, {
        executorId,
        model: optionalString(body.model),
        reason: optionalString(body.reason),
      });
      return { status: 200, body: result };
    } catch (error) {
      throw toRouteError(error);
    }
  });
}

async function streamRunEvents(
  runStreams: RunStreamStore | undefined,
  res: import("node:http").ServerResponse,
  signal: AbortSignal,
  options: { taskId: string; runId: string; afterSeq: number; heartbeatMs: number },
): Promise<void> {
  res.writeHead(200, SSE_HEADERS);
  res.flushHeaders?.();
  if (!runStreams) {
    res.end();
    return;
  }
  let last = options.afterSeq;
  const write = (event: RunStreamEvent) => {
    if (event.seq <= last) return;
    last = event.seq;
    res.write(`id: ${event.seq}\nevent: run_event\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const pending: RunStreamEvent[] = [];
  let replaying = true;
  const unsubscribe = runStreams.subscribe(options.taskId, options.runId, (event) => {
    if (replaying) pending.push(event);
    else write(event);
  });
  try {
    for (const event of runStreams.read(options.taskId, options.runId, options.afterSeq)) write(event);
    replaying = false;
    for (const event of pending) write(event);
    pending.length = 0;

    const heartbeat = setInterval(() => {
      if (signal.aborted) return;
      res.write(`: heartbeat ${Date.now()}\n\n`);
    }, options.heartbeatMs);
    heartbeat.unref?.();

    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      res.on("close", () => resolve());
    });
    clearInterval(heartbeat);
  } finally {
    replaying = false;
    unsubscribe();
    if (!res.writableEnded) res.end();
  }
}
