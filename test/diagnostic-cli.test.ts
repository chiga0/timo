import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ExecutorRegistry } from "../src/adapters/execution.js";
import { DeferredCallStore } from "../src/auth/deferred.js";
import { RiskClassifier } from "../src/auth/risk-classifier.js";
import { CapabilityInventory } from "../src/capabilities/inventory.js";
import { defaultConfig } from "../src/config.js";
import { inferEffectiveEnvironment, validateDiagnosticArgs } from "../src/gateway/diagnostic-cli.js";
import { CapabilityMcpGateway } from "../src/gateway/mcp-gateway.js";
import { registerDiagnosticTools, registerPlatformTools } from "../src/gateway/tools.js";
import { registerApi } from "../src/http/routes.js";
import { Router, startListener } from "../src/http/server.js";
import { DynamicPlatformAdapter } from "../src/platform/adapter.js";
import { TaskService } from "../src/service/task-service.js";
import { SettingsStore } from "../src/settings.js";
import { SkillRegistry } from "../src/skills/registry.js";
import { TaskStore } from "../src/store/tasks.js";

async function connectMcp(url: string): Promise<Client> {
  const client = new Client({ name: "diagnostic-test-client", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport);
  return client;
}

function parseMcpJson<T>(res: unknown): T {
  const content = (res as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0]!.text) as T;
}

test("validateDiagnosticArgs enforces allowlist, skips leading flags, and blocks mutating verbs", () => {
  const allowed = ["configure list", "sts GetCallerIdentity", "sls GetLogs", "oss ls"];

  const okGlobal = validateDiagnosticArgs(["--profile", "staging_obs", "--region=cn-hangzhou", "sls", "getlogs", "--query", "err"], allowed);
  assert.equal(okGlobal.ok, true);
  if (okGlobal.ok) assert.equal(okGlobal.matchedPrefix, "sls GetLogs");

  const okConfigure = validateDiagnosticArgs(["configure", "list"], allowed);
  assert.equal(okConfigure.ok, true);

  assert.equal(validateDiagnosticArgs(["configure", "set", "--profile", "x"], allowed).ok, false);
  assert.equal(validateDiagnosticArgs(["sls", "DeleteLogstore"], allowed).ok, false);
  assert.equal(validateDiagnosticArgs(["oss", "rm", "oss://bucket/key"], allowed).ok, false);
  assert.equal(validateDiagnosticArgs(["oss", "ls", "delete"], allowed).ok, false);
  assert.equal(validateDiagnosticArgs(["rds", "DescribeDBInstances"], allowed).ok, false);
  assert.equal(validateDiagnosticArgs(["sls", "GetLogs\0"], allowed).ok, false);
  assert.equal(validateDiagnosticArgs([], allowed).ok, false);
});

test("inferEffectiveEnvironment detects prod from connector, arg, or prod-prefixed profile", () => {
  assert.equal(inferEffectiveEnvironment("prod", "staging", ["sls", "GetLogs"]), "prod");
  assert.equal(inferEffectiveEnvironment("staging", "prod", ["sls", "GetLogs"]), "prod");
  assert.equal(inferEffectiveEnvironment("staging", undefined, ["--profile", "prod_obs_ro", "sls", "GetLogs"]), "prod");
  assert.equal(inferEffectiveEnvironment("staging", undefined, ["--profile=prod-ro", "sls", "GetLogs"]), "prod");
  assert.equal(inferEffectiveEnvironment("staging", undefined, ["--profile", "staging_ro", "sls", "GetLogs"]), "staging");
  assert.equal(inferEffectiveEnvironment("dev", undefined, ["sls", "GetLogs"]), "dev");
});

test("timo_run_diagnostic runs staging queries with redaction/truncation and enforces Tier 2 approval for prod", async () => {
  const root = mkdtempSync(join(tmpdir(), "timo-diag-"));
  const home = join(root, "home");
  const scriptPath = join(root, "mock-diag-cli.mjs");
  writeFileSync(
    scriptPath,
    [
      `#!${process.execPath}`,
      `const args = process.argv.slice(2);`,
      `if (args.includes("--large")) {`,
      `  process.stdout.write("A".repeat(400) + "\\n");`,
      `} else {`,
      `  process.stdout.write("ak=LTAI5tMockKey1234567890 token=abc123456 Bearer secret_bearer_token_value\\n");`,
      `  process.stdout.write("args=" + JSON.stringify(args) + "\\n");`,
      `}`,
    ].join("\n"),
    "utf8",
  );
  chmodSync(scriptPath, 0o755);

  const { service, db } = TaskService.open(defaultConfig({}, home));
  const settingsStore = new SettingsStore(home, {});
  const deferredCalls = new DeferredCallStore(db);
  const gateway = new CapabilityMcpGateway({
    service,
    deferredCalls,
    riskClassifier: new RiskClassifier(),
  });
  registerDiagnosticTools(gateway, { settingsStore, deferredCalls, maxOutputBytes: 180 });
  await gateway.start();

  try {
    settingsStore.save({
      ...settingsStore.load(),
      connections: [
        {
          id: "diag-staging",
          name: "Staging Diag",
          kind: "diagnostic_cli",
          baseUrl: `cli://${scriptPath}`,
          credentialKey: "",
          command: scriptPath,
          allowedSubcommands: ["sls GetLogs", "configure list"],
          environment: "staging",
        },
        {
          id: "diag-prod",
          name: "Prod Diag",
          kind: "diagnostic_cli",
          baseUrl: `cli://${scriptPath}`,
          credentialKey: "",
          command: scriptPath,
          allowedSubcommands: ["sls GetLogs"],
          environment: "prod",
        },
      ],
    });

    const review = service.createTask({
      requestId: "diag-review-1",
      kind: "review",
      requestText: "排查只读日志",
      repos: [],
    });
    const token = gateway.issueToken(review.taskId, 1);
    const mcp = await connectMcp(token.url);
    try {
      const listed = await mcp.listTools();
      assert.ok(listed.tools.some((t) => t.name === "timo_run_diagnostic"));

      // 1. Staging execution: succeeds with secret redaction.
      const stagingRes = await mcp.callTool({
        name: "timo_run_diagnostic",
        arguments: { connectorId: "diag-staging", args: ["--profile", "staging_ro", "sls", "GetLogs"] },
      });
      assert.equal(stagingRes.isError, false);
      const stagingData = parseMcpJson<{
        ok: boolean;
        stdout: string;
        redactedCount: number;
        environment: string;
      }>(stagingRes);
      assert.equal(stagingData.ok, true);
      assert.equal(stagingData.environment, "staging");
      assert.equal(stagingData.redactedCount >= 1, true);
      assert.doesNotMatch(stagingData.stdout, /LTAI5tMockKey1234567890/);
      assert.doesNotMatch(stagingData.stdout, /secret_bearer_token_value/);
      assert.match(stagingData.stdout, /\[REDACTED_ACCESS_KEY\]/);
      assert.match(stagingData.stdout, /Bearer \[REDACTED\]/);

      // 2. Output truncation check.
      const largeRes = await mcp.callTool({
        name: "timo_run_diagnostic",
        arguments: { connectorId: "diag-staging", args: ["sls", "GetLogs", "--large"] },
      });
      const largeData = parseMcpJson<{ truncated: boolean; stdout: string }>(largeRes);
      assert.equal(largeData.truncated, true);
      assert.match(largeData.stdout, /\.\.\.\[truncated\]/);

      // 3. Prod execution: first call pauses for Tier 2 `read_prod_logs` approval.
      const prodPaused = await mcp.callTool({
        name: "timo_run_diagnostic",
        arguments: { connectorId: "diag-prod", args: ["sls", "GetLogs"] },
      });
      const pausedData = parseMcpJson<{
        decision: string;
        paused: boolean;
        deferredCallId: string | null;
      }>(prodPaused);
      assert.equal(pausedData.decision, "needs_human");
      assert.equal(pausedData.paused, true);
      assert.ok(pausedData.deferredCallId);

      const waitingView = service.getTaskView(review.taskId)!;
      assert.equal(waitingView.task.status, "waiting");
      assert.equal(waitingView.task.waitingReason, "needs_human_decision");
      assert.equal(service.listInbox().some((i) => i.taskId === review.taskId && i.action === "read_prod_logs"), true);

      // 4. Approve Tier 2 and retry: executes cleanly.
      service.resolveAuthorization(review.taskId, { action: "read_prod_logs", approved: true });
      const prodAllowed = await mcp.callTool({
        name: "timo_run_diagnostic",
        arguments: { connectorId: "diag-prod", args: ["sls", "GetLogs"] },
      });
      assert.equal(prodAllowed.isError, false);
      const prodData = parseMcpJson<{ ok: boolean; environment: string }>(prodAllowed);
      assert.equal(prodData.ok, true);
      assert.equal(prodData.environment, "prod");
    } finally {
      await mcp.close();
    }
  } finally {
    await gateway.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("CapabilityInventory and connection test endpoint reflect diagnostic_cli connectors", async () => {
  const root = mkdtempSync(join(tmpdir(), "timo-diag-inv-"));
  const home = join(root, "home");
  const { service, db, bus, writer } = TaskService.open(defaultConfig({}, home));
  const settingsStore = new SettingsStore(home, {});
  const skillRegistry = new SkillRegistry(home, {});
  const executors = new ExecutorRegistry();
  const gateway = new CapabilityMcpGateway({ service });
  const platform = new DynamicPlatformAdapter(() => null);
  registerPlatformTools(gateway, { service, store: new TaskStore(db), platform });
  registerDiagnosticTools(gateway, { settingsStore });
  const capabilities = new CapabilityInventory({ settingsStore, skillRegistry, executors, gateway, policy: service.standingPolicy });
  const router = new Router();
  registerApi(router, {
    service,
    ledger: writer.ledger,
    bus,
    startedAt: new Date().toISOString(),
    t3Configured: false,
    settingsStore,
    skillRegistry,
    capabilities,
    mcpGateway: gateway,
  });
  const token = "diag-inv-token";
  const listener = await startListener({ router, target: { host: "127.0.0.1", port: 0 }, token });

  try {
    const emptySnap = capabilities.snapshot();
    assert.equal(emptySnap.actions.find((a) => a.id === "live_logs")?.status, "unavailable");
    assert.equal(capabilities.externalIssue(["live_logs"], "review", [], settingsStore.load())?.code, "capability_unavailable");

    const updated = settingsStore.save({
      ...settingsStore.load(),
      connections: [
        {
          id: "node-ok",
          name: "Node Diag",
          kind: "diagnostic_cli",
          baseUrl: `cli://${process.execPath}`,
          credentialKey: "",
          command: process.execPath,
          allowedSubcommands: ["sls GetLogs"],
          environment: "staging",
        },
        {
          id: "missing-bin",
          name: "Missing Diag",
          kind: "diagnostic_cli",
          baseUrl: "cli://definitely-missing-cli-xyz",
          credentialKey: "",
          command: "definitely-missing-cli-xyz",
          allowedSubcommands: ["sls GetLogs"],
          environment: "staging",
        },
      ],
    });
    const readySnap = capabilities.snapshot({ settings: updated });
    assert.equal(readySnap.actions.find((a) => a.id === "live_logs")?.status, "conditional");
    assert.equal(capabilities.externalIssue(["live_logs"], "review", [], updated), null);

    const okRes = await fetch(`http://127.0.0.1:${listener.port}/api/connections/node-ok/test`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(okRes.status, 200);
    assert.equal(((await okRes.json()) as { ok: boolean }).ok, true);

    const missingRes = await fetch(`http://127.0.0.1:${listener.port}/api/connections/missing-bin/test`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(missingRes.status, 200);
    assert.equal(((await missingRes.json()) as { ok: boolean }).ok, false);
  } finally {
    await listener.close();
    rmSync(root, { recursive: true, force: true });
  }
});
