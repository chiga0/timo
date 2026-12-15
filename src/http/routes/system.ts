import { discoverExecutorProviders, type ExecutorProviderCatalog } from "../../adapters/providers.js";
import type { TaskEvent } from "../../events/types.js";
import type { Router } from "../../http/server.js";
import { RouteError } from "../../http/server.js";
import { parseNonNegativeInt, parsePositiveInt, SSE_HEADERS, withMappedErrors, type ApiDeps } from "./shared.js";

export function registerSystemRoutes(router: Router, deps: ApiDeps, heartbeatMs: number): void {
  router.add("GET", "/api/health", () => ({
    body: {
      ok: true,
      startedAt: deps.startedAt,
      latestSeq: deps.ledger.latestSeq(),
      t3: deps.t3Configured ? "configured" : "unconfigured",
      defaultRepoPath: process.cwd(),
      executors: deps.executors?.snapshot() ?? [],
    },
  }));

  router.add("GET", "/api/executors", () => ({
    body: { executors: deps.executors?.snapshot() ?? [] },
  }));

  let cachedProviders: { at: number; data: Record<string, ExecutorProviderCatalog> } | null = null;
  router.add("GET", "/api/executors/providers", (context) => {
    const force = context.query.get("refresh") === "1";
    const now = Date.now();
    if (force || !cachedProviders || now - cachedProviders.at > 60_000) {
      cachedProviders = { at: now, data: discoverExecutorProviders() };
    }
    return { body: { providers: cachedProviders.data } };
  });

  router.add("GET", "/api/sandboxes", () => {
    return { body: { sandboxes: deps.sandboxPool?.snapshot() ?? [] } };
  });

  router.add("GET", "/api/metrics", (context) => {
    const limit = parsePositiveInt(context.query.get("limit"), 200);
    return { body: deps.service.efficiencyMetrics(limit) };
  });

  router.add("GET", "/api/tasks/:id/metrics", (context) => {
    const taskId = context.params.id!;
    return { body: withMappedErrors(() => deps.service.taskEfficiencyMetrics(taskId)) };
  });

  router.add("GET", "/api/capabilities", () => {
    if (!deps.capabilities) throw new RouteError(501, "unsupported", "capability inventory is not configured");
    return { body: { capabilities: deps.capabilities.snapshot() } };
  });

  router.add("GET", "/api/policy", () => ({
    body: withMappedErrors(() => deps.service.policySnapshot()),
  }));

  router.add("GET", "/api/events", (context) => {
    return {
      stream: async (res, signal) => {
        const afterSeq = parseNonNegativeInt(context.query.get("afterSeq"), 0);
        await streamEvents(deps, res, signal, { afterSeq, heartbeatMs });
      },
    };
  });
}

export interface StreamOptions {
  afterSeq: number;
  heartbeatMs: number;
  filter?: (event: TaskEvent) => boolean;
}

/**
 * Replays `seq > afterSeq` first, then forwards live bus events. The client's
 * `lastSeq` therefore never skips an event: the replay and the subscription are
 * installed before the first read, and duplicates are dropped by sequence.
 */
export async function streamEvents(
  deps: ApiDeps,
  res: import("node:http").ServerResponse,
  signal: AbortSignal,
  options: StreamOptions,
): Promise<void> {
  res.writeHead(200, SSE_HEADERS);
  res.flushHeaders?.();
  let last = options.afterSeq;

  const write = (event: TaskEvent) => {
    if (event.seq <= last) return;
    if (options.filter && !options.filter(event)) {
      last = event.seq;
      return;
    }
    last = event.seq;
    res.write(`id: ${event.seq}\nevent: task_event\ndata: ${JSON.stringify(event)}\n\n`);
  };

  const pending: TaskEvent[] = [];
  let replaying = true;
  const unsubscribe = deps.bus.on("*", (event) => {
    if (replaying) pending.push(event);
    else write(event);
  });

  try {
    const batchSize = 500;
    let cursor = options.afterSeq;
    for (;;) {
      const batch = deps.ledger.afterSeq(cursor, batchSize);
      for (const event of batch) write(event);
      if (batch.length < batchSize) break;
      cursor = batch[batch.length - 1]!.seq;
    }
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

export { parseNonNegativeInt };
