import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { TaskService } from "../service/task-service.js";
import { AuthorizationEvaluator } from "../auth/evaluator.js";
import type { DeferredCallStore } from "../auth/deferred.js";
import type { RiskClassifier } from "../auth/risk-classifier.js";

/**
 * Local Capability MCP Gateway (Step 4.1).
 *
 * Exposes a Streamable HTTP MCP server on loopback (`127.0.0.1`) under
 * `/mcp/:taskId/:generation/:nonce` enforcing four gates on every request:
 * 1. Generation Fencing Token: revoked or stale generation returns HTTP 403 `GENERATION_REVOKED`.
 * 2. Tool Visibility Pruning: `tools/list` returns ONLY tools permitted by the
 *    task's current `GrantRevision` (or Tier 0 policy); direct `tools/call` on
 *    ungranted tools is also rejected.
 * 3. In-place grant elevation (`timo_request_grant`): Tier 1 auto-grants silently
 *    and immediately widens visible tools; Tier 2 parks in `waiting(needs_human_decision)`
 *    without failing the task.
 * 4. Credential isolation: business credentials live only inside the gateway
 *    process and are never passed to worker subprocesses.
 */

export interface GatewayCallContext {
  taskId: string;
  generation: number;
  nonce: string;
  service: TaskService;
  credentials: Record<string, string | undefined>;
}

export interface GatewayToolResult {
  isError?: boolean;
  data: unknown;
}

export interface GatewayToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Action required in GrantRevision (or Tier 0 policy). Absent means always visible (e.g. `timo_request_grant`). */
  requiredAction?: string;
  /** Optional environment scope for permission check. */
  requiredEnvironment?: string | null;
  handler: (args: Record<string, unknown>, ctx: GatewayCallContext) => Promise<GatewayToolResult>;
}

export interface ProactiveSessionState {
  noopCalled: boolean;
  outboxIds: string[];
}

export interface ChiefSession {
  /** Only this turn's submitted text or this occurrence's assignment. Never resolve from chat history. */
  currentMessage?: string;
  /** 主对话本轮的指定会审成员。只能由服务端从设置读取。 */
  pinnedReviewTeam?: string[];
  /** Only the submitted turn may supply review evidence. Never read this from tool arguments. */
  reviewAttachments?: import("../store/attachments.js").ReviewAttachmentRef[];
  /** 同一持久事件重试时沿用的派单幂等范围。 */
  idempotencyScope?: string;
  sessionId?: string;
  executorId?: string;
  model?: string;
  readOnly?: boolean;
  proactiveState?: ProactiveSessionState;
}

// Apply the read-only boundary before evaluating Tier 0 and explicit grants.
// The only local write here is the worker's own progress note.
const REVIEW_TOOLS = new Set([
  "timo_workspace_list",
  "timo_worktree_list",
  "timo_read_logs",
  "timo_run_diagnostic",
  "timo_memory_list",
  "timo_memory_read",
  "timo_update_task_progress",
]);

const READ_ONLY_CHIEF_TOOLS = new Set([
  "timo_list_tasks",
  "timo_get_task_detail",
  "timo_list_inbox",
  "timo_list_capabilities",
  "timo_list_skills",
  "timo_read_skill",
  "timo_memory_list",
  "timo_memory_read",
  "timo_read_knowledge",
  "timo_list_timers",
  "timo_proactive_noop",
  "timo_outbox_send",
]);

export interface ChiefToolContext {
  nonce: string;
  session: ChiefSession;
  service: TaskService;
  credentials: Record<string, string | undefined>;
}

export interface ChiefToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>, ctx: ChiefToolContext) => Promise<GatewayToolResult>;
}

interface ActiveToken {
  taskId: string;
  generation: number;
  nonce: string;
  revoked: boolean;
}

export interface CapabilityMcpGatewayOptions {
  service: TaskService;
  host?: string;
  port?: number;
  /** Real platform credentials held strictly inside the gateway process. */
  credentials?: Record<string, string | undefined>;
  /** Dynamic credentials resolver (overrides static credentials on every tool call). */
  credentialsProvider?: () => Record<string, string | undefined>;
  deferredCalls?: DeferredCallStore;
  riskClassifier?: RiskClassifier;
  onError?: (error: unknown) => void;
}

const MCP_PATH_RE = /^\/mcp\/([^/]+)\/(\d+)\/([^/]+)$/;
const CHIEF_MCP_PATH_RE = /^\/mcp\/chief\/([^/]+)$/;
const CHIEF_CALL_PATH_RE = /^\/mcp\/chief\/([^/]+)\/call$/;

export class CapabilityMcpGateway {
  private readonly tools = new Map<string, GatewayToolDefinition>();
  private readonly chiefTools = new Map<string, ChiefToolDefinition>();
  /** Keyed by `${taskId}:${generation}` -> active fencing token. */
  private readonly tokens = new Map<string, ActiveToken>();
  /** Active short-lived nonces for Chief-of-Staff Main Chat sessions. */
  private readonly chiefSessions = new Map<string, ChiefSession>();
  private readonly credentials: Record<string, string | undefined>;
  private server: HttpServer | null = null;
  private boundPort: number | null = null;
  private readonly host: string;

  constructor(private readonly options: CapabilityMcpGatewayOptions) {
    this.host = options.host ?? "127.0.0.1";
    this.credentials = options.credentials ?? {};
    this.registerBuiltinRequestGrant();
  }

  /** Registers a controlled capability tool on the gateway (for background Worker tasks). */
  registerTool(definition: GatewayToolDefinition): void {
    this.tools.set(definition.name, definition);
  }

  hasWorkerTool(name: string): boolean {
    return this.tools.has(name);
  }

  /** Registers a Chief-of-Staff control-plane tool (strictly isolated to `/mcp/chief/:nonce`). */
  registerChiefTool(definition: ChiefToolDefinition): void {
    this.chiefTools.set(definition.name, definition);
  }

  /** Lists all registered Chief-of-Staff control-plane tool names. */
  listChiefToolNames(): string[] {
    return [...this.chiefTools.keys()];
  }

  /** Issues a short-lived Chief-of-Staff MCP URL for one Main Chat turn. */
  issueChiefToken(session: ChiefSession = {}): { nonce: string; path: string; url: string } {
    const nonce = randomBytes(24).toString("base64url");
    this.chiefSessions.set(nonce, session);
    const path = `/mcp/chief/${nonce}`;
    const port = this.boundPort ?? this.options.port ?? 0;
    return { nonce, path, url: `http://${this.host}:${port}${path}` };
  }

  /** Revokes a Chief-of-Staff session nonce when the Main Chat turn finishes. */
  revokeChief(nonce: string): void {
    this.chiefSessions.delete(nonce);
  }

  get port(): number | null {
    return this.boundPort;
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server && this.boundPort !== null) {
      return { host: this.host, port: this.boundPort };
    }
    const server = createServer((req, res) => {
      void this.handleHttp(req, res).catch((error) => {
        this.options.onError?.(error);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: { code: "internal", message: error instanceof Error ? error.message : String(error) } }));
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.options.port ?? 0, this.host, () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    this.server = server;
    this.boundPort = port;
    return { host: this.host, port };
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    this.boundPort = null;
    this.chiefSessions.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  /**
   * Issues a short-lived fencing token URL for `(taskId, generation)` and
   * revokes any older generations for that same task.
   */
  issueToken(taskId: string, generation: number): { nonce: string; url: string; path: string } {
    for (const [key, entry] of this.tokens.entries()) {
      if (entry.taskId === taskId && entry.generation < generation) {
        entry.revoked = true;
        this.tokens.set(key, entry);
      }
    }
    const nonce = randomBytes(24).toString("base64url");
    this.tokens.set(`${taskId}:${generation}`, { taskId, generation, nonce, revoked: false });
    const path = `/mcp/${encodeURIComponent(taskId)}/${generation}/${nonce}`;
    const port = this.boundPort ?? this.options.port ?? 0;
    return { nonce, path, url: `http://${this.host}:${port}${path}` };
  }

  /** Convenience method matching `TaskRunner`'s `mcpGateway.issueUrl` hook. */
  issueUrl(taskId: string, generation: number): string {
    return this.issueToken(taskId, generation).url;
  }

  /** Revokes the active fencing token(s) for `taskId` (optionally a single generation). */
  revoke(taskId: string, generation?: number): void {
    for (const [key, entry] of this.tokens.entries()) {
      if (entry.taskId !== taskId) continue;
      if (generation !== undefined && entry.generation !== generation) continue;
      entry.revoked = true;
      this.tokens.set(key, entry);
    }
  }

  /** Evaluates whether `tool` is currently visible/callable for `taskId`. */
  isToolAllowed(taskId: string, tool: GatewayToolDefinition): boolean {
    if (this.options.service.coordinator.parentOf(taskId)) {
      return ["timo_ask_coordinator", "timo_memory_list", "timo_memory_read", "timo_update_task_progress"].includes(tool.name)
        && this.options.service.getTaskView(taskId)?.task.status === "running";
    }
    if (tool.name === "timo_ask_coordinator") return false;
    const view = this.options.service.getTaskView(taskId);
    if (!view) return false;
    if (view.task.kind === "review" && !REVIEW_TOOLS.has(tool.name)) return false;
    if (!tool.requiredAction) return true;

    // 1. Check explicit grants in the latest GrantRevision.
    const nowMs = Date.now();
    const granted = view.grants.some((grant) => {
      if (grant.action !== tool.requiredAction) return false;
      if (grant.expiresAt && Date.parse(grant.expiresAt) <= nowMs) return false;
      if (tool.requiredEnvironment && grant.environment && grant.environment !== tool.requiredEnvironment) return false;
      return true;
    });
    if (granted) return true;

    // 2. Check StandingPolicy Tier 0 (default allow without prompt). Tier 1 and Tier 2
    //    are NOT implicitly visible until granted via GrantRevision.
    const evaluator = new AuthorizationEvaluator(this.options.service.standingPolicy);
    const decision = evaluator.classify({
      action: tool.requiredAction,
      environment: tool.requiredEnvironment ?? null,
    });
    return decision.kind === "allow";
  }

  /** Returns the pruned tool list visible to `taskId` right now. */
  visibleTools(taskId: string): GatewayToolDefinition[] {
    const out: GatewayToolDefinition[] = [];
    for (const tool of this.tools.values()) {
      if (this.isToolAllowed(taskId, tool)) out.push(tool);
    }
    return out;
  }

  /** Validates `(taskId, generation, nonce)` against both memory fencing table and DB execution state. */
  validateFencing(taskId: string, generation: number, nonce: string): { ok: true } | { ok: false; code: "GENERATION_REVOKED"; message: string } {
    const entry = this.tokens.get(`${taskId}:${generation}`);
    if (!entry || entry.revoked || !safeEquals(entry.nonce, nonce)) {
      return { ok: false, code: "GENERATION_REVOKED", message: `fencing token for ${taskId} g${generation} is revoked or invalid` };
    }
    const view = this.options.service.getTaskView(taskId);
    if (!view || !this.options.service.taskExecutionReachable(taskId)) {
      return { ok: false, code: "GENERATION_REVOKED", message: `execution for task ${taskId} has been revoked` };
    }
    if (view.execution && view.execution.generation !== generation) {
      return {
        ok: false,
        code: "GENERATION_REVOKED",
        message: `generation g${generation} is stale; current generation is g${view.execution.generation}`,
      };
    }
    return { ok: true };
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${this.host}`);

    // Chief-of-Staff HTTP JSON shortcut (`/mcp/chief/:nonce/call`) so CLI adapters
    // without native MCP config flags (e.g. Pi) can invoke the exact same scoped
    // Chief-of-Staff tools via `$TIMO_MCP_GATEWAY_URL/call` with the same short-lived nonce.
    const chiefCallMatch = CHIEF_CALL_PATH_RE.exec(url.pathname);
    if (chiefCallMatch) {
      const nonce = decodeURIComponent(chiefCallMatch[1]!);
      if (!this.hasChiefNonce(nonce)) {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: { code: "SESSION_REVOKED", message: "chief session token is invalid or revoked" } }));
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: { code: "method_not_allowed", message: "use POST" } }));
        return;
      }
      let rawBody = "";
      for await (const chunk of req) {
        rawBody += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        if (rawBody.length > 256 * 1024) {
          res.writeHead(413, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: { code: "payload_too_large", message: "request body too large" } }));
          return;
        }
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody || "{}") as Record<string, unknown>;
      } catch {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: { code: "invalid_json", message: "invalid JSON body" } }));
        return;
      }
      const name = typeof body.tool === "string" ? body.tool.trim() : "";
      const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : {};
      const tool = this.chiefTools.get(name);
      if (!tool) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ isError: true, code: "TOOL_NOT_FOUND", message: `unknown chief tool ${name}`, available: this.listChiefToolNames() }));
        return;
      }
      try {
        const session = this.chiefSessions.get(nonce);
        if (!session) {
          res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: { code: "SESSION_REVOKED", message: "chief session expired" } }));
          return;
        }
        if (session.readOnly && !READ_ONLY_CHIEF_TOOLS.has(name)) {
          res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              isError: true,
              data: { code: "PERMISSION_DENIED", message: `tool ${name} is disabled in read-only webhook session` },
            }),
          );
          return;
        }
        const result = await tool.handler(args, {
          nonce,
          session,
          service: this.options.service,
          credentials: this.options.credentialsProvider ? this.options.credentialsProvider() : this.credentials,
        });
        res.writeHead(result.isError ? 400 : 200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ isError: true, data: { code: "TOOL_ERROR", message: error instanceof Error ? error.message : String(error) } }));
      }
      return;
    }

    // Chief-of-Staff Main Chat MCP endpoint (isolated from Worker tools).
    const chiefMatch = CHIEF_MCP_PATH_RE.exec(url.pathname);
    if (chiefMatch) {
      const nonce = decodeURIComponent(chiefMatch[1]!);
      if (!this.hasChiefNonce(nonce)) {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: { code: "SESSION_REVOKED", message: "chief session token is invalid or revoked" } }));
        return;
      }
      const mcp = this.createChiefMcpServer(nonce);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close().catch(() => undefined);
        void mcp.close().catch(() => undefined);
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }

    const match = MCP_PATH_RE.exec(url.pathname);
    if (!match) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "unknown gateway path" } }));
      return;
    }
    const taskId = decodeURIComponent(match[1]!);
    const generation = Number(match[2]!);
    const nonce = decodeURIComponent(match[3]!);

    const fencing = this.validateFencing(taskId, generation, nonce);
    if (!fencing.ok) {
      res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { code: fencing.code, message: fencing.message } }));
      return;
    }

    // Stateless per-request MCP server & transport: guarantees live GrantRevision
    // pruning and immediate fencing revocation on every JSON-RPC request.
    const mcp = this.createScopedMcpServer({ taskId, generation, nonce });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close().catch(() => undefined);
      void mcp.close().catch(() => undefined);
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  }

  private hasChiefNonce(nonce: string): boolean {
    for (const active of this.chiefSessions.keys()) {
      if (safeEquals(active, nonce)) return true;
    }
    return false;
  }

  private createChiefMcpServer(nonce: string): McpServer {
    const server = new McpServer(
      { name: "timo-chief-of-staff", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const session = this.chiefSessions.get(nonce);
      const allowed = [...this.chiefTools.values()].filter((tool) => !session?.readOnly || READ_ONLY_CHIEF_TOOLS.has(tool.name));
      return {
        tools: allowed.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema as { type: "object"; properties?: Record<string, object>; required?: string[] },
        })),
      };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: rawArgs } = request.params;
      const session = this.chiefSessions.get(nonce);
      if (!session) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: "SESSION_REVOKED", message: "chief session expired" }) }],
        };
      }
      if (session.readOnly && !READ_ONLY_CHIEF_TOOLS.has(name)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ code: "PERMISSION_DENIED", message: `tool ${name} is disabled in read-only webhook session` }),
            },
          ],
        };
      }
      const tool = this.chiefTools.get(name);
      if (!tool) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: "TOOL_NOT_FOUND", message: `unknown chief tool ${name}` }) }],
        };
      }
      const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
      try {
        const result = await tool.handler(args, {
          nonce,
          session,
          service: this.options.service,
          credentials: this.options.credentialsProvider ? this.options.credentialsProvider() : this.credentials,
        });
        return {
          isError: result.isError === true,
          content: [{ type: "text", text: JSON.stringify(result.data) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ code: "TOOL_ERROR", message: error instanceof Error ? error.message : String(error) }),
            },
          ],
        };
      }
    });

    return server;
  }

  private createScopedMcpServer(scope: { taskId: string; generation: number; nonce: string }): McpServer {
    const server = new McpServer(
      { name: "timo-capability-gateway", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const visible = this.visibleTools(scope.taskId);
      return {
        tools: visible.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema as { type: "object"; properties?: Record<string, object>; required?: string[] },
        })),
      };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: rawArgs } = request.params;
      // Re-verify fencing immediately before tool execution.
      const check = this.validateFencing(scope.taskId, scope.generation, scope.nonce);
      if (!check.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: check.code, message: check.message }) }],
        };
      }
      const tool = this.tools.get(name);
      if (!tool) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: "TOOL_NOT_FOUND", message: `unknown tool ${name}` }) }],
        };
      }
      if (!this.isToolAllowed(scope.taskId, tool)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                code: "PERMISSION_DENIED",
                tool: name,
                requiredAction: tool.requiredAction,
                message: `tool ${name} is not granted for task ${scope.taskId}`,
              }),
            },
          ],
        };
      }

      const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};

      // Auto-mode RiskClassifier defense-in-depth (never weakens Tier 2 red lines).
      if (this.options.riskClassifier && name !== "timo_request_grant") {
        const verdict = this.options.riskClassifier.evaluate({
          toolName: name,
          action: tool.requiredAction,
          environment: tool.requiredEnvironment ?? null,
          resource: typeof args.repo === "string" ? args.repo : typeof args.resource === "string" ? args.resource : null,
          args,
        });
        if (verdict.decision === "block_with_guidance") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  code: "RISK_BLOCKED",
                  tool: name,
                  reason: verdict.reason,
                  saferAlternative: verdict.saferAlternative,
                }),
              },
            ],
          };
        }
        if (verdict.decision === "escalate_tier2") {
          const targetEnv = verdict.targetEnvironment ?? "prod";
          const action =
            (name === "timo_read_logs" || name === "timo_run_diagnostic") && targetEnv === "prod"
              ? "read_prod_logs"
              : tool.requiredAction ?? name;
          const resource = typeof args.repo === "string" ? args.repo : typeof args.resource === "string" ? args.resource : null;
          const view = this.options.service.getTaskView(scope.taskId);
          const nowMs = Date.now();
          const hasUserGrant =
            view?.grants.some((g) => {
              if (g.identity !== "user" || g.action !== action) return false;
              if (g.expiresAt && Date.parse(g.expiresAt) <= nowMs) return false;
              if (g.environment && g.environment !== targetEnv) return false;
              return true;
            }) === true;
          const hasApprovedDeferred =
            this.options.deferredCalls?.hasApprovedOrResumedCall(scope.taskId, name, args) === true;

          if (!hasUserGrant && !hasApprovedDeferred) {
            const outcome = this.options.service.requestAuthorization(
              scope.taskId,
              { action, environment: targetEnv, resource },
              { forceTier2: true, reason: verdict.reason },
            );
            const deferred =
              outcome.decision === "needs_human"
                ? this.options.deferredCalls?.create({
                    taskId: scope.taskId,
                    generation: scope.generation,
                    toolName: name,
                    action,
                    environment: targetEnv,
                    resource,
                    args,
                    callerRunId: view?.task.runId ?? null,
                    callerThreadId: view?.task.threadId ?? null,
                  })
                : undefined;
            return {
              isError: outcome.decision === "deny",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ...outcome,
                    paused: outcome.decision === "needs_human",
                    deferredCallId: deferred?.callId ?? null,
                    escalatedByRiskClassifier: true,
                    reason: verdict.reason,
                  }),
                },
              ],
            };
          }
        }
      }

      try {
        const result = await tool.handler(args, {
          taskId: scope.taskId,
          generation: scope.generation,
          nonce: scope.nonce,
          service: this.options.service,
          credentials: this.options.credentialsProvider ? this.options.credentialsProvider() : this.credentials,
        });
        return {
          isError: result.isError === true,
          content: [{ type: "text", text: JSON.stringify(result.data) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ code: "TOOL_ERROR", message: error instanceof Error ? error.message : String(error) }),
            },
          ],
        };
      }
    });

    return server;
  }

  private registerBuiltinRequestGrant(): void {
    this.registerTool({
      name: "timo_ask_coordinator",
      description: "Recall the shared goal, constraints and prior answers. Only set needsDecision when a missing human decision blocks this review. Never grants permissions.",
      inputSchema: { type: "object", required: ["question"], properties: {
        question: { type: "string", maxLength: 800 }, needsDecision: { type: "boolean" },
      } },
      handler: async (args, ctx) => ({
        data: ctx.service.askCoordinator(ctx.taskId, typeof args.question === "string" ? args.question : "", args.needsDecision === true),
      }),
    });
    this.registerTool({
      name: "timo_request_grant",
      description: "Request a permission grant for the current task. Tier 1 grants silently; Tier 2 pauses the task for human approval.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", description: "Action identifier, e.g. open_pull_request, read_logs, read_prod_logs, deploy_prod" },
          environment: { type: "string", description: "Target environment: dev, staging, or prod" },
          resource: { type: "string", description: "Target resource or repository" },
          toolName: { type: "string", description: "Optional tool name to resume once approved" },
          toolArgs: { type: "object", description: "Optional tool arguments to resume once approved" },
        },
        required: ["action"],
      },
      handler: async (args, ctx) => {
        const action = typeof args.action === "string" ? args.action.trim() : "";
        if (action === "") {
          return { isError: true, data: { code: "INVALID_INPUT", message: "action is required" } };
        }
        const environment = typeof args.environment === "string" ? args.environment : null;
        const resource = typeof args.resource === "string" ? args.resource : null;
        const outcome = ctx.service.requestAuthorization(ctx.taskId, { action, environment, resource });
        let deferredCallId: string | null = null;
        if (outcome.decision === "needs_human" && this.options.deferredCalls) {
          const toolName = typeof args.toolName === "string" && args.toolName.trim() ? args.toolName.trim() : action;
          const toolArgs =
            args.toolArgs && typeof args.toolArgs === "object" && !Array.isArray(args.toolArgs)
              ? (args.toolArgs as Record<string, unknown>)
              : {};
          const view = ctx.service.getTaskView(ctx.taskId);
          const created = this.options.deferredCalls.create({
            taskId: ctx.taskId,
            generation: ctx.generation,
            toolName,
            action,
            environment,
            resource,
            args: toolArgs,
            callerRunId: view?.task.runId ?? null,
            callerThreadId: view?.task.threadId ?? null,
          });
          deferredCallId = created.callId;
        }
        return {
          isError: outcome.decision === "deny",
          data: {
            ...outcome,
            paused: outcome.decision === "needs_human",
            ...(deferredCallId ? { deferredCallId } : {}),
            visibleTools: this.visibleTools(ctx.taskId).map((t) => t.name),
          },
        };
      },
    });
  }
}

function safeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
