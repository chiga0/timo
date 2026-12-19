import { parseDailyBriefing } from "../../always-on/daily-briefings.js";
import { createHmac } from "node:crypto";
import { runAlwaysOnEvals } from "../../always-on/evals.js";
import type { InboxEventStatus } from "../../always-on/event-inbox.js";
import type { OutboxStatus } from "../../always-on/message-outbox.js";
import { parseMissedRunPolicy, type TimerKind, type TimerStatus } from "../../always-on/timers.js";
import type { Router } from "../../http/server.js";
import { RouteError } from "../../http/server.js";
import type { MemoryCategory } from "../../memory/store.js";
import { asRecord, optionalString, parsePositiveInt, readHeader, requireString, safeStrEquals, type ApiDeps } from "./shared.js";

export function registerAlwaysOnRoutes(router: Router, deps: ApiDeps): void {
  router.add("GET", "/api/memory", (context) => {
    if (!deps.memoryStore) return { body: { entries: [] } };
    const cat = optionalString(context.query.get("category")) as MemoryCategory | undefined;
    return { body: { entries: deps.memoryStore.list(cat) } };
  });

  router.add("GET", "/api/memory/:key", (context) => {
    if (!deps.memoryStore) throw new RouteError(501, "unsupported", "memory store is not configured");
    const entry = deps.memoryStore.read(context.params.key!);
    if (!entry) throw new RouteError(404, "not_found", `memory ${context.params.key} not found`);
    return { body: entry };
  });

  router.add("PUT", "/api/memory/:key", (context) => {
    if (!deps.memoryStore) throw new RouteError(501, "unsupported", "memory store is not configured");
    const key = context.params.key!;
    const body = asRecord(context.body);
    const categoryRaw = optionalString(body.category);
    const category: MemoryCategory =
      categoryRaw === "instructions" || categoryRaw === "note" || categoryRaw === "task_progress" || categoryRaw === "past_reports"
        ? categoryRaw
        : key === "instructions"
          ? "instructions"
          : key === "past_reports"
            ? "past_reports"
            : key.startsWith("task:")
              ? "task_progress"
              : "note";
    const title = optionalString(body.title) ?? key;
    const content = typeof body.content === "string" ? body.content : "";
    try {
      const meta = deps.memoryStore.write({
        key,
        category,
        title,
        summary: optionalString(body.summary),
        content,
        updatedBy: "user",
      });
      return { body: { meta } };
    } catch (error) {
      throw new RouteError(400, "invalid_input", error instanceof Error ? error.message : String(error));
    }
  });

  router.add("DELETE", "/api/memory/:key", (context) => {
    if (!deps.memoryStore) throw new RouteError(501, "unsupported", "memory store is not configured");
    const deleted = deps.memoryStore.delete(context.params.key!);
    return { body: { deleted, key: context.params.key } };
  });

  router.add("POST", "/api/memory/dream", async () => {
    if (!deps.memoryDreamer) throw new RouteError(501, "unsupported", "memory dreamer is not configured");
    const report = await deps.memoryDreamer.runDreamCycle();
    return { body: report };
  });

  router.add("GET", "/api/timers", (context) => {
    if (!deps.timerStore) return { body: { timers: [] } };
    const includeDone = context.query.get("includeDone") === "1";
    const status = optionalString(context.query.get("status")) as TimerStatus | undefined;
    return { body: { timers: deps.timerStore.list({ status, includeDone }) } };
  });

  router.add("POST", "/api/timers", (context) => {
    if (!deps.timerStore) throw new RouteError(501, "unsupported", "timer store is not configured");
    const body = asRecord(context.body);
    const kind = body.kind === "schedule" ? "schedule" : body.kind === "followup" ? "followup" : null;
    if (!kind) throw new RouteError(400, "invalid_input", "kind must be followup or schedule");
    const name = requireString(body.name, "name");
    const prompt = requireString(body.prompt, "prompt");
    try {
      const timer = deps.timerStore.create({
        ...parseDailyBriefing(body.dailyBriefing, body.city),
        kind: kind as TimerKind,
        missedRunPolicy: body.missedRunPolicy === undefined ? undefined : parseMissedRunPolicy(body.missedRunPolicy),
        name,
        prompt,
        cronExpr: optionalString(body.cronExpr) ?? null,
        intervalMs: typeof body.intervalMs === "number" ? body.intervalMs : undefined,
        delayMs: typeof body.delayMs === "number" ? body.delayMs : undefined,
        nextRunAt: optionalString(body.nextRunAt),
        sessionId: optionalString(body.sessionId) ?? null,
        taskId: optionalString(body.taskId) ?? null,
        executorId: optionalString(body.executorId) ?? null,
        model: optionalString(body.model) ?? null,
        enabled: body.enabled !== false,
      });
      return { status: 201, body: { timer } };
    } catch (error) {
      throw new RouteError(400, "invalid_input", error instanceof Error ? error.message : String(error));
    }
  });

  router.add("PATCH", "/api/timers/:id", (context) => {
    if (!deps.timerStore) throw new RouteError(501, "unsupported", "timer store is not configured");
    const body = asRecord(context.body);
    try {
      const updated = deps.timerStore.update(context.params.id!, {
        missedRunPolicy: body.missedRunPolicy === undefined ? undefined : parseMissedRunPolicy(body.missedRunPolicy),
        name: optionalString(body.name),
        prompt: optionalString(body.prompt),
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
        cronExpr: optionalString(body.cronExpr),
        intervalMs: typeof body.intervalMs === "number" ? body.intervalMs : undefined,
        nextRunAt: optionalString(body.nextRunAt),
      });
      if (!updated) throw new RouteError(404, "not_found", `timer ${context.params.id} not found`);
      return { body: { timer: updated } };
    } catch (error) {
      if (error instanceof RouteError) throw error;
      throw new RouteError(400, "invalid_input", error instanceof Error ? error.message : String(error));
    }
  });

  router.add("POST", "/api/timers/:id/cancel", (context) => {
    if (!deps.timerStore) throw new RouteError(501, "unsupported", "timer store is not configured");
    const cancelled = deps.timerStore.cancel(context.params.id!);
    if (!cancelled) throw new RouteError(404, "not_found", `active timer ${context.params.id} not found`);
    return { body: { cancelled: true, timerId: context.params.id } };
  });

  router.add("DELETE", "/api/timers/:id", (context) => {
    if (!deps.timerStore) throw new RouteError(501, "unsupported", "timer store is not configured");
    const deleted = deps.timerStore.delete(context.params.id!);
    if (!deleted) throw new RouteError(404, "not_found", `timer ${context.params.id} not found`);
    return { body: { deleted: true, timerId: context.params.id } };
  });

  router.add("POST", "/api/timers/:id/trigger", (context) => {
    if (!deps.timerStore || !deps.eventInbox) {
      throw new RouteError(501, "unsupported", "timer scheduler is not configured");
    }
    const fired = deps.timerStore.fireTimer(context.params.id!, deps.eventInbox, new Date(), { force: true });
    if (!fired) throw new RouteError(404, "not_found", `active timer ${context.params.id} not found`);
    deps.proactiveRunner?.wake();
    return { status: 202, body: fired };
  });

  router.add("GET", "/api/events/inbox", (context) => {
    if (!deps.eventInbox) return { body: { events: [] } };
    const status = optionalString(context.query.get("status")) as InboxEventStatus | undefined;
    const source = optionalString(context.query.get("source"));
    const limit = parsePositiveInt(context.query.get("limit"), 50);
    return { body: { events: deps.eventInbox.list({ status, source, limit }) } };
  });

  router.add("POST", "/api/webhooks/:source", (context) => {
    if (!deps.eventInbox) throw new RouteError(501, "unsupported", "event inbox is not configured");
    const source = context.params.source!.trim();
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(source)) {
      throw new RouteError(400, "invalid_input", "webhook source must match /^[a-zA-Z0-9._-]{1,64}$/");
    }

    const settings = deps.settingsStore?.load();
    const secretKey = settings?.notifications?.webhookSecretKey?.trim();
    if (secretKey) {
      const secret = deps.settingsStore?.resolveGatewayCredentials()[secretKey]?.trim();
      if (!secret) {
        throw new RouteError(401, "unauthorized", `webhook secret '${secretKey}' is configured but unset`);
      }
      const hdrSecret = readHeader(context.headers, "x-timo-webhook-secret");
      const hdrSig = readHeader(context.headers, "x-hub-signature-256");
      const payloadBytes = context.rawBody ?? Buffer.from(JSON.stringify(context.body ?? {}), "utf8");
      const expectedSig = `sha256=${createHmac("sha256", secret).update(payloadBytes).digest("hex")}`;
      const okDirect = hdrSecret ? safeStrEquals(hdrSecret, secret) : false;
      const okSig = hdrSig ? safeStrEquals(hdrSig, expectedSig) : false;
      if (!okDirect && !okSig) {
        throw new RouteError(401, "unauthorized", "invalid webhook secret or signature");
      }
    }

    const body = asRecord(context.body);
    const sourceEventId =
      readHeader(context.headers, "x-github-delivery") ??
      readHeader(context.headers, "x-gitlab-event-uuid") ??
      readHeader(context.headers, "x-event-id") ??
      optionalString(body.eventId) ??
      optionalString(body.id) ??
      null;
    const taskId = optionalString(body.taskId) ?? null;
    const sessionId = optionalString(body.sessionId) ?? null;

    const enqueued = deps.eventInbox.enqueue({
      inboxKey: `webhook:${source}${taskId ? `:${taskId}` : ""}`,
      source: `webhook:${source}`,
      sourceEventId,
      eventType: "webhook_received",
      sessionId,
      taskId,
      payload: context.body ?? {},
    });
    deps.proactiveRunner?.wake();
    return {
      status: 202,
      body: {
        ok: true,
        eventId: enqueued.event.eventId,
        deduplicated: enqueued.deduplicated,
      },
    };
  });

  router.add("GET", "/api/outbox", (context) => {
    if (!deps.messageOutbox) return { body: { messages: [] } };
    const status = optionalString(context.query.get("status")) as OutboxStatus | undefined;
    const limit = parsePositiveInt(context.query.get("limit"), 50);
    return { body: { messages: deps.messageOutbox.list({ status, limit }) } };
  });

  router.add("POST", "/api/outbox/flush", (context) => {
    if (!deps.outboxDispatcher) throw new RouteError(501, "unsupported", "outbox dispatcher is not configured");
    const body = asRecord(context.body);
    const result = deps.outboxDispatcher.flush(new Date(), { forceAll: body.forceAll === true });
    return { body: result };
  });

  router.add("POST", "/api/notifications/test", async () => {
    if (!deps.externalChannels) {
      return { body: { results: [] } };
    }
    const results = await deps.externalChannels.testAll();
    return { body: { results } };
  });

  router.add("GET", "/api/notifications/deliveries", (context) => {
    if (!deps.notificationDeliveryStore) return { body: { deliveries: [] } };
    const limit = parsePositiveInt(context.query.get("limit"), 30);
    return { body: { deliveries: deps.notificationDeliveryStore.list(limit) } };
  });

  router.add("POST", "/api/notifications/deliveries/retry", async () => {
    if (!deps.externalChannels) {
      return { body: { retried: 0, succeeded: 0, failed: 0 } };
    }
    const result = await deps.externalChannels.retryFailed();
    return { body: result };
  });

  router.add("GET", "/api/evals/always-on", async () => {
    const report = await runAlwaysOnEvals();
    return { body: report };
  });
}
