import type { Router } from "../../http/server.js";
import { RouteError } from "../../http/server.js";
import type { ChatStreamBus, ChatStreamFrame } from "../../store/chat.js";
import {
  asRecord,
  formatChatCursor,
  optionalString,
  optionalStringArray,
  parseChatCursor,
  parsePositiveInt,
  requireString,
  SSE_HEADERS,
  withMappedErrors,
  type ApiDeps,
} from "./shared.js";

export function registerChatRoutes(router: Router, deps: ApiDeps, heartbeatMs: number): void {
  router.add("GET", "/api/chat", (context) => {
    const limit = parsePositiveInt(context.query.get("limit"), 200);
    const requestedSessionId = optionalString(context.query.get("sessionId"));
    const main = deps.chatStore?.mainView();
    const sessionId = main ? requestedSessionId ?? main.sessionId : null;
    const current = main?.sessionId === sessionId ? main : undefined;
    const hiddenThrough = current?.hiddenThrough ?? 0;
    if (requestedSessionId && deps.chatStore && !deps.chatStore.getSession(requestedSessionId)) {
      throw new RouteError(404, "not_found", "会话已不存在。");
    }
    const before =
      deps.chatStore && sessionId
        ? deps.chatStore.page(sessionId, { limit, hiddenThrough, before: parseChatCursor(context.query.get("before")) })
        : null;
    const messages = before ? before.messages : [];
    const session = deps.chatStore && sessionId ? deps.chatStore.getSession(sessionId) : undefined;
    const settings = deps.settingsStore?.load();
    const skills = deps.skillRegistry ? deps.skillRegistry.list(settings) : [];
    const docFolders = (settings?.folders ?? []).filter((f) => f.kind === "docs").length;
    const explicitKnowledge = (settings?.knowledge ?? []).filter((k) => k.enabled).length;
    const capabilities = deps.capabilities?.snapshot({ settings, skills });
    const contextSummary = {
      folderCount: (settings?.folders ?? []).length,
      knowledgeCount: capabilities?.knowledgeCount ?? explicitKnowledge + docFolders,
      enabledSkillCount: skills.filter((s) => s.enabled).length,
      totalSkillCount: skills.length,
      connectionCount: (settings?.connections ?? []).length,
      chiefMcpTools: deps.mcpGateway?.listChiefToolNames?.() ?? [],
      capabilities,
      ...(deps.memoryStore ? { memoryCount: deps.memoryStore.list().length } : {}),
      ...(deps.timerStore ? { activeTimerCount: deps.timerStore.list().length } : {}),
    };
    return {
      body: {
        messages,
        sessionId: session?.sessionId ?? sessionId,
        sessionTitle: session?.title ?? "",
        viewVersion: current?.viewVersion ?? 0,
        hiddenThrough,
        nextBefore: before ? formatChatCursor(before.nextBefore) : null,
        hasMore: before?.hasMore ?? false,
        contextSummary,
      },
    };
  });

  const changeView = (action: "clear" | "restore", raw: unknown) => {
    if (!deps.chatStore) throw new RouteError(501, "unsupported", "chat store is not configured");
    const body = asRecord(raw);
    const sessionId = body.sessionId === undefined ? undefined : requireString(body.sessionId, "sessionId");
    const viewVersion = body.viewVersion;
    if (viewVersion !== undefined && (typeof viewVersion !== "number" || !Number.isSafeInteger(viewVersion) || viewVersion < 0)) {
      throw new RouteError(400, "invalid_input", "viewVersion must be a non-negative integer");
    }
    const view = deps.chatStore.setMainView(action, { sessionId, viewVersion });
    if (!view) throw new RouteError(409, "view_changed", "主对话已更新，请刷新后再操作。");
    deps.chatBus?.publish({ event: "chat_view", data: view });
    return view;
  };
  router.add("POST", "/api/chat/clear", (context) => ({ body: changeView("clear", context.body) }));
  router.add("POST", "/api/chat/restore", (context) => ({ body: changeView("restore", context.body) }));

  router.add("GET", "/api/chat/sessions", () => {
    if (!deps.chatStore) return { body: { sessions: [], defaultSessionId: null } };
    const defaultSessionId = deps.chatStore.defaultSessionId();
    return { body: { sessions: deps.chatStore.listSessions(), defaultSessionId } };
  });

  router.add("POST", "/api/chat/sessions", (context) => {
    if (!deps.chatStore) {
      throw new RouteError(501, "unsupported", "chat store is not configured");
    }
    const body = asRecord(context.body);
    const rawTitle = typeof body.title === "string" ? body.title : "";
    return { status: 201, body: { session: deps.chatStore.createSession(rawTitle.slice(0, 120)) } };
  });

  router.add("PATCH", "/api/chat/sessions/:id", (context) => {
    if (!deps.chatStore) {
      throw new RouteError(501, "unsupported", "chat store is not configured");
    }
    const id = context.params.id!;
    const body = asRecord(context.body);
    const title = typeof body.title === "string" ? body.title.trim().slice(0, 120) : "";
    const session = deps.chatStore.renameSession(id, title);
    if (!session) {
      throw new RouteError(404, "not_found", `chat session ${id} not found`);
    }
    return { body: { session } };
  });

  router.add("DELETE", "/api/chat/sessions/:id", async (context) => {
    if (!deps.chatStore) {
      throw new RouteError(501, "unsupported", "chat store is not configured");
    }
    const id = context.params.id!;
    const result = deps.chatStore.deleteSession(id);
    if (!result.deleted) {
      throw new RouteError(404, "not_found", `chat session ${id} not found`);
    }
    await deps.chatRunner?.stop({ sessionId: id });
    return {
      body: {
        deleted: true,
        sessionId: id,
        removedMessages: result.removedMessages,
        defaultSessionId: deps.chatStore.defaultSessionId(),
      },
    };
  });

  router.add("POST", "/api/attachments", (context) => {
    if (!deps.attachments) {
      throw new RouteError(501, "unsupported", "attachment store is not configured");
    }
    const body = asRecord(context.body);
    const dataBase64 = requireString(body.dataBase64, "dataBase64");
    const attachment = withMappedErrors(() =>
      deps.attachments!.saveBase64({
        name: optionalString(body.name),
        mimeType: optionalString(body.mimeType),
        dataBase64,
      }),
    );
    return { status: 201, body: { attachment } };
  });

  router.add("GET", "/api/attachments/:id", (context) => {
    if (!deps.attachments) {
      throw new RouteError(501, "unsupported", "attachment store is not configured");
    }
    const id = requireString(context.params.id, "id");
    const found = deps.attachments.readBytes(id);
    if (!found) {
      throw new RouteError(404, "not_found", `attachment ${id} not found`);
    }
    const disposition = found.attachment.isImage
      ? "inline"
      : `attachment; filename*=UTF-8''${encodeURIComponent(found.attachment.name)}`;
    return {
      stream: async (res) => {
        res.writeHead(200, {
          "content-type": found.attachment.mimeType,
          "content-length": String(found.bytes.byteLength),
          "content-disposition": disposition,
          "x-content-type-options": "nosniff",
          "cache-control": "private, max-age=3600",
        });
        res.end(found.bytes);
      },
    };
  });

  router.add("DELETE", "/api/attachments/:id", (context) => {
    if (!deps.attachments) {
      throw new RouteError(501, "unsupported", "attachment store is not configured");
    }
    const id = requireString(context.params.id, "id");
    return { body: { deleted: deps.attachments.delete(id), id } };
  });

  router.add("POST", "/api/chat/send", (context) => {
    if (!deps.chatRunner) {
      throw new RouteError(501, "unsupported", "main chat runner is not configured");
    }
    const body = asRecord(context.body);
    const attachmentIds = optionalStringArray(body.attachmentIds);
    const text = typeof body.text === "string" ? body.text : "";
    if (text.trim() === "" && (!attachmentIds || attachmentIds.length === 0)) {
      throw new RouteError(400, "invalid_input", "text or attachmentIds is required");
    }
    const mode = body.mode === "sse_log" || body.mode === "repo_delivery" || body.mode === "auto" ? body.mode : "auto";
    const result = withMappedErrors(() =>
      deps.chatRunner!.send({
        text,
        sessionId: optionalString(body.sessionId),
        mode,
        executorId: optionalString(body.executorId),
        model: optionalString(body.model),
        sourcePath: optionalString(body.sourcePath),
        baseRef: optionalString(body.baseRef),
        branch: optionalString(body.branch),
        workspaceMode: body.workspaceMode === "branch" || body.workspaceMode === "isolated" ? body.workspaceMode : undefined,
        checkCommand: optionalString(body.checkCommand),
        maxRepairRounds: typeof body.maxRepairRounds === "number" ? body.maxRepairRounds : undefined,
        attachmentIds,
      }),
    );
    return { status: 201, body: result };
  });

  router.add("POST", "/api/chat/stop", async (context) => {
    if (!deps.chatRunner) return { body: { stopped: 0 } };
    const body = asRecord(context.body);
    const result = await deps.chatRunner.stop({ messageId: optionalString(body.messageId) });
    return { body: result };
  });

  router.add("DELETE", "/api/chat", async (context) => {
    const sessionId = optionalString(context.query.get("sessionId"));
    const messageId = optionalString(context.query.get("messageId"));
    if (!deps.chatStore) return { body: { cleared: false } };
    if (messageId) {
      if (deps.chatRunner) await deps.chatRunner.stop({ messageId });
      return { body: { deleted: deps.chatStore.remove(messageId), messageId } };
    }
    if (!sessionId || sessionId === deps.chatStore.defaultSessionId()) {
      const view = changeView("clear", { sessionId });
      return { body: { ...view, cleared: true, deleted: false, removedMessages: 0 } };
    }
    const target = sessionId;
    const removed = deps.chatStore.deleteSession(target);
    await deps.chatRunner?.stop({ sessionId: target });
    return { body: { cleared: true, deleted: removed.deleted, sessionId: target, removedMessages: removed.removedMessages } };
  });

  router.add("GET", "/api/chat/stream", () => {
    return {
      stream: async (res, signal) => {
        await streamChatFrames(deps.chatBus, res, signal, heartbeatMs);
      },
    };
  });
}

async function streamChatFrames(
  chatBus: ChatStreamBus | undefined,
  res: import("node:http").ServerResponse,
  signal: AbortSignal,
  heartbeatMs: number,
): Promise<void> {
  res.writeHead(200, SSE_HEADERS);
  res.flushHeaders?.();
  if (!chatBus) {
    res.end();
    return;
  }
  const write = (frame: ChatStreamFrame) => {
    if (signal.aborted || res.writableEnded) return;
    res.write(`event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`);
  };
  const unsubscribe = chatBus.subscribe(write);
  const heartbeat = setInterval(() => {
    if (signal.aborted || res.writableEnded) return;
    res.write(`: heartbeat ${Date.now()}\n\n`);
  }, heartbeatMs);
  heartbeat.unref?.();
  try {
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      res.on("close", () => resolve());
    });
  } finally {
    clearInterval(heartbeat);
    unsubscribe();
    if (!res.writableEnded) res.end();
  }
}
