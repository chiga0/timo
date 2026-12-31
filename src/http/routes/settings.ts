import type { Router } from "../../http/server.js";
import { RouteError } from "../../http/server.js";
import { EnterpriseGitPlatformAdapter } from "../../platform/adapter.js";
import { resolveDiagnosticBinary } from "../../gateway/diagnostic-cli.js";
import { inspectLocalFolder, pickNativeFolder, probeLocalPlatformAuth, scanWorkspaceRoot } from "../../workspace/inspect.js";
import { WorkspaceError } from "../../workspace/manager.js";
import { asRecord, optionalString, optionalStringArray, requireString, withMappedErrors, type ApiDeps } from "./shared.js";

export function registerSettingsRoutes(router: Router, deps: ApiDeps): void {
  router.add("GET", "/api/settings", () => {
    if (!deps.settingsStore) {
      throw new RouteError(501, "unsupported", "settings store is not configured");
    }
    const settings = deps.settingsStore.load();
    const inspectedFolders = Object.fromEntries(
      (settings.folders ?? []).map((f) => [f.id, inspectLocalFolder(f.path)]),
    );
    return {
      body: {
        settings,
        paths: deps.settingsStore.inspectPaths(settings),
        folderMeta: inspectedFolders,
        localAuth: probeLocalPlatformAuth(Object.values(inspectedFolders)),
        credentials: deps.settingsStore.listCredentialStatuses(),
      },
    };
  });

  router.add("PUT", "/api/settings", (context) => {
    if (!deps.settingsStore) {
      throw new RouteError(501, "unsupported", "settings store is not configured");
    }
    const saved = deps.settingsStore.save(context.body);
    const inspectedFolders = Object.fromEntries(
      (saved.folders ?? []).map((f) => [f.id, inspectLocalFolder(f.path)]),
    );
    return {
      body: {
        settings: saved,
        paths: deps.settingsStore.inspectPaths(saved),
        folderMeta: inspectedFolders,
        localAuth: probeLocalPlatformAuth(Object.values(inspectedFolders)),
        credentials: deps.settingsStore.listCredentialStatuses(),
      },
    };
  });

  router.add("POST", "/api/fs/pick-folder", async () => {
    const picked = await pickNativeFolder();
    if (picked.cancelled || !picked.path) {
      return { body: { cancelled: true, ...(picked.error ? { error: picked.error } : {}) } };
    }
    return { body: { cancelled: false, folder: inspectLocalFolder(picked.path) } };
  });

  router.add("POST", "/api/fs/inspect-folder", (context) => {
    const body = asRecord(context.body);
    const path = requireString(body.path, "path");
    return { body: { folder: inspectLocalFolder(path) } };
  });

  router.add("POST", "/api/workspace/scan-root", async (context) => {
    const body = asRecord(context.body);
    let rootPath = optionalString(body.path);
    if (!rootPath) {
      const picked = await pickNativeFolder();
      if (picked.cancelled || !picked.path) {
        return { body: { cancelled: true, folders: [], ...(picked.error ? { error: picked.error } : {}) } };
      }
      rootPath = picked.path;
    }
    const discovered = scanWorkspaceRoot(rootPath, 2, 40);
    return { body: { cancelled: false, rootPath, folders: discovered } };
  });

  router.add("GET", "/api/workspaces", () => {
    if (!deps.workspaces) {
      return { body: { branchWorktrees: [], worktrees: [] } };
    }
    const taskMeta = (id: string | null | undefined): { title: string; status: string } | null => {
      if (!id) return null;
      try {
        const task = deps.service.getTask(id);
        return { title: task.title ?? id.slice(0, 8), status: task.status };
      } catch {
        return null;
      }
    };
    const branchWorktrees = deps.workspaces.listBranchWorktrees().map((bw) => {
      const leaseTask = taskMeta(bw.lease?.taskId);
      const lastTask = taskMeta(bw.lastTaskId);
      return {
        ...bw,
        leaseTaskTitle: leaseTask?.title ?? null,
        leaseTaskStatus: leaseTask?.status ?? null,
        lastTaskTitle: lastTask?.title ?? null,
      };
    });
    const items = deps.workspaces.listWorkspaces().map((ws) => {
      let taskStatus = "unknown";
      let taskTitle = ws.taskId.slice(0, 8);
      try {
        const task = deps.service.getTask(ws.taskId);
        taskStatus = task.status;
        taskTitle = task.title ?? taskTitle;
      } catch {
        // orphaned worktree from a cleared DB
      }
      return { ...ws, taskStatus, taskTitle };
    });
    return { body: { branchWorktrees, worktrees: items } };
  });

  router.add("POST", "/api/workspaces/cleanup", (context) => {
    if (!deps.workspaces) {
      return { body: { removed: 0, skipped: 0, details: [] } };
    }
    const body = asRecord(context.body);
    const force = body.force === true;
    const rawBranchKey = body.branchKey;
    const rawTaskId = body.taskId;
    const targetGen = typeof body.generation === "number" ? body.generation : undefined;

    if (rawBranchKey !== undefined) {
      if (typeof rawBranchKey !== "string" || !/^[0-9a-f]{16}$/.test(rawBranchKey.trim())) {
        throw new RouteError(400, "invalid_input", "branchKey must be a 16-character hex key");
      }
      const branchKey = rawBranchKey.trim();
      try {
        const res = deps.workspaces.removeBranchWorktree(branchKey, { force });
        if (!res.removed && res.reason === "not_found") {
          throw new RouteError(404, "not_found", `branch worktree ${branchKey} not found`);
        }
        return { body: { removed: res.removed ? 1 : 0, skipped: res.removed ? 0 : 1, details: [{ branchKey, ...res }] } };
      } catch (error) {
        if (error instanceof RouteError) throw error;
        const code = error instanceof WorkspaceError ? error.code : "cleanup_failed";
        throw new RouteError(409, code, error instanceof Error ? error.message : String(error));
      }
    }

    if (rawTaskId !== undefined) {
      if (typeof rawTaskId !== "string" || rawTaskId.trim() === "") {
        throw new RouteError(400, "invalid_input", "taskId must be a non-empty string");
      }
      const targetTaskId = rawTaskId.trim();
      const gen = targetGen ?? 1;
      if (!force) {
        try {
          const task = deps.service.getTask(targetTaskId);
          if (!["completed", "failed", "stopped"].includes(task.status)) {
            throw new RouteError(409, "task_active", `task ${targetTaskId} is ${task.status}; stop it first or pass force=true`);
          }
        } catch (error) {
          if (error instanceof RouteError) throw error;
        }
      }
      try {
        const res = deps.workspaces.teardown(targetTaskId, gen, { force });
        return { body: { removed: res.removed ? 1 : 0, skipped: res.removed ? 0 : 1, details: [{ taskId: targetTaskId, generation: gen, ...res }] } };
      } catch (error) {
        const code = error instanceof WorkspaceError ? error.code : "dirty_workspace";
        throw new RouteError(409, code, error instanceof Error ? error.message : String(error));
      }
    }

    const terminalStatuses = new Set(["completed", "failed", "stopped", "unknown"]);
    const all = deps.workspaces.listWorkspaces();
    let removed = 0;
    let skipped = 0;
    const details: Array<{ taskId?: string; generation?: number; branchKey?: string; removed: boolean; reason?: string }> = [];
    for (const ws of all) {
      let status = "unknown";
      try {
        status = deps.service.getTask(ws.taskId).status;
      } catch {
        // orphaned
      }
      if (!terminalStatuses.has(status)) {
        skipped += 1;
        details.push({ taskId: ws.taskId, generation: ws.generation, removed: false, reason: `task_${status}` });
        continue;
      }
      try {
        const res = deps.workspaces.teardown(ws.taskId, ws.generation, { force });
        if (res.removed) removed += 1;
        else skipped += 1;
        details.push({ taskId: ws.taskId, generation: ws.generation, ...res });
      } catch (error) {
        skipped += 1;
        details.push({ taskId: ws.taskId, generation: ws.generation, removed: false, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    if (body.includeBranches === true) {
      for (const bw of deps.workspaces.listBranchWorktrees()) {
        try {
          const res = deps.workspaces.removeBranchWorktree(bw.branchKey, { force });
          if (res.removed) removed += 1;
          else skipped += 1;
          details.push({ branchKey: bw.branchKey, ...res });
        } catch (error) {
          skipped += 1;
          details.push({ branchKey: bw.branchKey, removed: false, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    return { body: { removed, skipped, details } };
  });

  router.add("GET", "/api/credentials", () => {
    if (!deps.settingsStore) {
      throw new RouteError(501, "unsupported", "settings store is not configured");
    }
    return { body: { credentials: deps.settingsStore.listCredentialStatuses() } };
  });

  router.add("PUT", "/api/credentials", (context) => {
    if (!deps.settingsStore) {
      throw new RouteError(501, "unsupported", "settings store is not configured");
    }
    const body = asRecord(context.body);
    const key = requireString(body.key, "key");
    const value = typeof body.value === "string" ? body.value : "";
    try {
      const status = deps.settingsStore.setCredential(key, value);
      return { body: { credential: status, credentials: deps.settingsStore.listCredentialStatuses() } };
    } catch (error) {
      throw new RouteError(400, "invalid_input", error instanceof Error ? error.message : String(error));
    }
  });

  router.add("POST", "/api/connections/:id/test", async (context) => {
    if (!deps.settingsStore) {
      throw new RouteError(501, "unsupported", "settings store is not configured");
    }
    const settings = deps.settingsStore.load();
    const conn = settings.connections.find((c) => c.id === context.params.id);
    if (!conn) {
      throw new RouteError(404, "not_found", `connection ${context.params.id} not found`);
    }
    const credentials = deps.settingsStore.resolveGatewayCredentials();
    if (conn.kind === "diagnostic_cli") {
      const cmd = conn.command ?? "";
      const binary = cmd ? resolveDiagnosticBinary(cmd) : null;
      return {
        body: {
          connectionId: conn.id,
          ok: Boolean(binary),
          message: binary
            ? `本机命令可用：${binary}（环境 ${conn.environment ?? "staging"}，允许子命令 ${conn.allowedSubcommands?.length ?? 0} 项）`
            : `未在 PATH 中找到可执行命令：${cmd || "未填写"}`,
        },
      };
    }
    if (conn.kind === "enterprise_git" || conn.kind === "gitlab") {
      const adapter = new EnterpriseGitPlatformAdapter({
        baseUrl: conn.baseUrl,
        apiPath: conn.apiPath,
        authHeader: conn.authHeader,
        credentialKey: conn.credentialKey,
      });
      const result = await adapter.testConnection(credentials);
      return { body: { connectionId: conn.id, ...result } };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    timer.unref?.();
    try {
      const res = await fetch(conn.baseUrl, { method: "HEAD", signal: controller.signal });
      return {
        body: {
          connectionId: conn.id,
          ok: res.status < 500,
          status: res.status,
          message: `端点可达（HTTP ${res.status}）`,
        },
      };
    } catch (error) {
      return {
        body: {
          connectionId: conn.id,
          ok: false,
          message: `连接失败：${error instanceof Error ? error.message : String(error)}`,
        },
      };
    } finally {
      clearTimeout(timer);
    }
  });

  router.add("GET", "/api/skills", () => {
    if (!deps.skillRegistry) {
      return { body: { managedDir: null, skills: [], externalSources: [] } };
    }
    const settings = deps.settingsStore?.load();
    return {
      body: {
        managedDir: deps.skillRegistry.managedDir,
        skills: deps.skillRegistry.list(settings),
        externalSources: deps.skillRegistry.discoverExternalSources(),
      },
    };
  });

  router.add("POST", "/api/skills", (context) => {
    if (!deps.skillRegistry) {
      throw new RouteError(501, "unsupported", "skill registry is not configured");
    }
    const body = asRecord(context.body);
    const name = requireString(body.name, "name");
    const description = requireString(body.description, "description");
    const content = requireString(body.content, "content");
    const saved = withMappedErrors(() =>
      deps.skillRegistry!.saveManaged({
        id: optionalString(body.id),
        name,
        description,
        content,
        scope: optionalString(body.scope),
      }),
    );
    return { status: 201, body: { skill: saved } };
  });

  router.add("PATCH", "/api/skills/:id", (context) => {
    if (!deps.settingsStore) {
      throw new RouteError(501, "unsupported", "settings store is not configured");
    }
    const id = context.params.id!;
    const body = asRecord(context.body);
    const current = deps.settingsStore.load();
    const existing = current.skillConfigs?.[id] ?? {};
    const nextOverride = {
      ...existing,
      ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      ...(typeof body.scope === "string" && body.scope.trim() !== "" ? { scope: body.scope.trim() } : {}),
    };
    const saved = deps.settingsStore.save({
      ...current,
      skillConfigs: {
        ...(current.skillConfigs ?? {}),
        [id]: nextOverride,
      },
    });
    const skills = deps.skillRegistry ? deps.skillRegistry.list(saved) : [];
    return { body: { skill: skills.find((s) => s.id === id) ?? null, skills } };
  });

  router.add("DELETE", "/api/skills/:id", (context) => {
    if (!deps.skillRegistry) {
      throw new RouteError(501, "unsupported", "skill registry is not configured");
    }
    const id = context.params.id!;
    const deleted = withMappedErrors(() => deps.skillRegistry!.deleteManaged(id));
    if (!deleted) {
      throw new RouteError(404, "not_found", `managed skill ${id} not found`);
    }
    return { body: { deleted: true, id } };
  });

  router.add("POST", "/api/skills/import", (context) => {
    if (!deps.skillRegistry) {
      throw new RouteError(501, "unsupported", "skill registry is not configured");
    }
    const body = asRecord(context.body);
    const sourceDir = requireString(body.sourceDir, "sourceDir");
    const skillIds = optionalStringArray(body.skillIds);
    const overwrite = body.overwrite === true;
    const outcome = withMappedErrors(() => deps.skillRegistry!.importFromDir(sourceDir, { skillIds, overwrite }));
    const settings = deps.settingsStore?.load();
    return {
      status: 201,
      body: {
        ...outcome,
        skills: deps.skillRegistry.list(settings),
      },
    };
  });

  router.add("POST", "/api/skills/resync", (context) => {
    if (!deps.skillRegistry) {
      throw new RouteError(501, "unsupported", "skill registry is not configured");
    }
    const body = asRecord(context.body);
    const sourceDirs = optionalStringArray(body.sourceDirs);
    const skillIds = optionalStringArray(body.skillIds);
    const dryRun = body.dryRun === true;
    const report = withMappedErrors(() => deps.skillRegistry!.resyncManaged({ sourceDirs, skillIds, dryRun }));
    const settings = deps.settingsStore?.load();
    return { body: { ...report, skills: deps.skillRegistry.list(settings) } };
  });
}
