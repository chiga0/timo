import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilityMcpGateway } from "../src/gateway/mcp-gateway.js";
import { registerChiefTools } from "../src/gateway/chief-tools.js";
import { defaultConfig } from "../src/config.js";
import { AttachmentStore, MAX_ATTACHMENT_BYTES } from "../src/store/attachments.js";
import { ChatStore, ChatStreamBus } from "../src/store/chat.js";
import { TaskStore } from "../src/store/tasks.js";
import { ArtifactStore } from "../src/store/artifacts.js";
import { TaskService } from "../src/service/task-service.js";
import { TaskRunner } from "../src/service/runner.js";
import { MainChatRunner } from "../src/service/chat-runner.js";
import { ExecutorRegistry, type ExecutionAdapter } from "../src/adapters/execution.js";
import { Router } from "../src/http/server.js";
import { registerApi } from "../src/http/routes.js";

async function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "timo-attachments-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

describe("Chat Attachments: storage, safety, persistence and prompt injection", () => {
  it("saves images & text files with 0600 isolation, blocks traversal, redacts text preview, and deletes cleanly", async () => {
    await withTempDir((dir) => {
      const store = new AttachmentStore(dir);

      const img = store.saveBase64({
        name: "../../evil/screenshot.png",
        mimeType: "image/png",
        dataBase64: TINY_PNG_BASE64,
      });
      assert.equal(img.name, "screenshot.png");
      assert.equal(img.isImage, true);
      assert.ok(img.filePath.startsWith(store.dir));
      assert.ok(existsSync(img.filePath));
      assert.equal(store.get("../etc/passwd"), null);
      assert.equal(store.readTextPreview(img), null, "images should not be inline-previewed as text");

      const logFile = store.saveBase64({
        name: "error.log",
        mimeType: "text/plain",
        dataBase64: Buffer.from("ERROR token=sk-live-secret-1234567890 failed\n", "utf8").toString("base64"),
      });
      assert.equal(logFile.isImage, false);
      const preview = store.readTextPreview(logFile);
      assert.ok(preview);
      assert.match(preview.text, /ERROR/);
      assert.doesNotMatch(preview.text, /sk-live-secret-1234567890/);

      // SVG is NOT treated as inline image (XSS prevention)
      const svg = store.saveBase64({
        name: "icon.svg",
        mimeType: "image/svg+xml",
        dataBase64: Buffer.from("<svg><script>alert(1)</script></svg>", "utf8").toString("base64"),
      });
      assert.equal(svg.isImage, false);

      // Oversized attachment is rejected
      const tooBig = Buffer.alloc(MAX_ATTACHMENT_BYTES + 16, 0x41).toString("base64");
      assert.throws(() => store.saveBase64({ name: "huge.bin", mimeType: "application/octet-stream", dataBase64: tooBig }), /limit/);

      // Delete removes disk file and metadata
      assert.equal(store.delete(img.id), true);
      assert.equal(existsSync(img.filePath), false);
      assert.equal(store.get(img.id), null);
    });
  });

  it("persists attachments on chat messages, allows image-only send, and injects local paths + redacted text into executor prompt", async () => {
    await withTempDir(async (dir) => {
      const { service, db, bus, writer } = TaskService.open(defaultConfig({}, dir));
      const chatStore = new ChatStore(db);
      const chatBus = new ChatStreamBus();
      const attachments = new AttachmentStore(dir);

      let capturedPrompt = "";
      const fakeAdapter: ExecutionAdapter = {
        id: "fake-exec",
        probe: async () => ({
          id: "fake-exec",
          kind: "cli",
          available: true,
          capabilities: { streaming: true, steer: false, mcpGateway: false, handoff: false, structuredOutput: false },
        }),
        spawn: async (req) => {
          capturedPrompt = req.prompt;
          return { runId: req.runId, externalId: null, status: "succeeded", output: "已查看截图和日志。", exitCode: 0 };
        },
        resume: async (runId) => ({ runId, externalId: null, status: "failed", output: "", exitCode: 1 }),
        steer: async () => ({ accepted: false }),
        interrupt: async () => ({ interrupted: true }),
      };
      const executors = new ExecutorRegistry();
      executors.register(fakeAdapter);
      await executors.probeAll();

      const chatRunner = new MainChatRunner({
        home: dir,
        chatStore,
        chatBus,
        service,
        executors,
        attachments,
      });

      const router = new Router();
      registerApi(router, {
        service,
        ledger: writer.ledger,
        bus,
        startedAt: new Date().toISOString(),
        t3Configured: false,
        chatStore,
        attachments,
        chatBus,
        chatRunner,
      });

      const callApi = async (method: string, path: string, body?: unknown) => {
        const match = await router.dispatch({
          method,
          path,
          query: new URLSearchParams(),
          params: {},
          body,
          accept: "application/json",
          trustedLocal: true,
        });
        assert.ok(match);
        return match.route.handler({
          method,
          path,
          query: new URLSearchParams(),
          params: match.params,
          body,
          accept: "application/json",
          trustedLocal: true,
        });
      };

      try {
        // Upload one screenshot and one log file via HTTP route
        const imgRes = await callApi("POST", "/api/attachments", {
          name: "ui-bug.png",
          mimeType: "image/png",
          dataBase64: TINY_PNG_BASE64,
        });
        assert.equal(imgRes.status, 201);
        const imgAtt = (imgRes.body as { attachment: { id: string; filePath: string } }).attachment;

        const txtRes = await callApi("POST", "/api/attachments", {
          name: "trace.txt",
          mimeType: "text/plain",
          dataBase64: Buffer.from("line 1: timeout\n", "utf8").toString("base64"),
        });
        const txtAtt = (txtRes.body as { attachment: { id: string; filePath: string } }).attachment;

        // Send message with empty text + two attachments
        const sendRes = await callApi("POST", "/api/chat/send", {
          text: "",
          executorId: "fake-exec",
          attachmentIds: [imgAtt.id, txtAtt.id],
        });
        assert.equal(sendRes.status, 201);
        const sent = sendRes.body as { kind: string; userMessage: { attachments?: Array<{ id: string }> } };
        assert.equal(sent.kind, "chat");
        assert.equal(sent.userMessage.attachments?.length, 2);

        // Wait briefly for async spawn to capture prompt
        await new Promise((r) => setTimeout(r, 40));
        assert.ok(capturedPrompt.includes(imgAtt.filePath), "executor prompt must include local image path");
        assert.ok(capturedPrompt.includes(txtAtt.filePath), "executor prompt must include local text file path");
        assert.ok(capturedPrompt.includes("line 1: timeout"), "executor prompt should inline small UTF-8 file preview");

        // Reloading chat messages preserves attachments from SQLite
        const listed = chatStore.list(20);
        const persistedUser = listed.find((m) => m.role === "user");
        assert.equal(persistedUser?.attachments?.length, 2);
        assert.equal(persistedUser?.attachments?.[0]?.name, "ui-bug.png");
      } finally {
        service.close();
      }
    });
  });

  it("streams live chat_step tool progress and auto-resumes Main Chat once on wall-clock timeout", async () => {
    await withTempDir(async (dir) => {
      const { service, db } = TaskService.open(defaultConfig({}, dir));
      const chatStore = new ChatStore(db);
      const chatBus = new ChatStreamBus();
      const observedSteps: Array<{ type: string; summary: string }> = [];
      let doneContent = "";
      let doneStatus = "";
      chatBus.subscribe((frame) => {
        if (frame.event === "chat_step") observedSteps.push({ type: frame.data.type, summary: frame.data.summary });
        if (frame.event === "chat_done") {
          doneContent = frame.data.content;
          doneStatus = frame.data.status;
        }
      });

      let resumedCalls = 0;
      const resumableAdapter: ExecutionAdapter = {
        id: "resumable-exec",
        probe: async () => ({
          id: "resumable-exec",
          kind: "cli",
          available: true,
          capabilities: { streaming: true, resume: true, steer: true, mcpGateway: false, handoff: false, structuredOutput: false },
        }),
        spawn: async (req, onEvent) => {
          onEvent({ seq: 1, runId: req.runId, taskId: req.taskId, type: "tool_call", at: Date.now(), summary: "bash(git diff --stat)" });
          onEvent({ seq: 2, runId: req.runId, taskId: req.taskId, type: "text_delta", at: Date.now(), summary: "已完成第一阶段审查。" });
          onEvent({
            seq: 3,
            runId: req.runId,
            taskId: req.taskId,
            type: "error",
            at: Date.now(),
            summary: "Warning: running headless with --yolo and no sandbox. or set QWEN_CODE_SUPPRESS_YOLO_WARNING=1 to silence this notice. Run aborted: wall-clock budget of 120s exceeded (--max-wall-time).",
          });
          return { runId: req.runId, externalId: "sess-123", status: "timed_out", exitCode: 1, output: "" };
        },
        resume: async (runId, onEvent) => {
          resumedCalls += 1;
          onEvent({ seq: 4, runId, taskId: "chat:resume", type: "tool_call", at: Date.now(), summary: "read(final-check.ts)" });
          onEvent({ seq: 5, runId, taskId: "chat:resume", type: "text_delta", at: Date.now(), summary: "最终结论：全部校验通过。" });
          return { runId: `${runId}-resume`, externalId: "sess-123", status: "succeeded", exitCode: 0, output: "最终结论：全部校验通过。" };
        },
        steer: async () => ({ accepted: false }),
        interrupt: async () => ({ interrupted: true }),
      };

      const executors = new ExecutorRegistry();
      executors.register(resumableAdapter);
      await executors.probeAll();

      const chatRunner = new MainChatRunner({
        home: dir,
        chatStore,
        chatBus,
        service,
        executors,
        chatTimeoutMs: 600_000,
      });

      try {
        chatRunner.send({ text: "帮我深度评审这个 85 文件的 MR", executorId: "resumable-exec" });
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(resumedCalls, 1, "should automatically resume once on timeout");
        assert.equal(doneStatus, "done");
        assert.match(doneContent, /已完成第一阶段审查/);
        assert.match(doneContent, /最终结论：全部校验通过/);
        assert.ok(observedSteps.some((s) => s.summary.includes("git diff --stat")));
        assert.ok(observedSteps.some((s) => s.summary.includes("自动续接")));
        assert.ok(observedSteps.some((s) => s.summary.includes("final-check.ts")));
      } finally {
        service.close();
      }
    });
  });

  it("imposes no artificial wall-clock timeout by default and routes MR/PR review prompts to Chief-of-Staff LLM (zero regex hijacking)", async () => {
    await withTempDir(async (dir) => {
      const cfg = defaultConfig({}, dir);
      assert.equal(cfg.runDeadlineMs, 0, "defaultConfig should not impose an arbitrary 120s kill limit");

      const { service, db } = TaskService.open(cfg);
      const chatStore = new ChatStore(db);
      const chatBus = new ChatStreamBus();

      let seenTimeoutMs: number | undefined = -1;
      let lastPrompt = "";
      const fakeAdapter: ExecutionAdapter = {
        id: "no-timeout-exec",
        probe: async () => ({
          id: "no-timeout-exec",
          kind: "cli",
          available: true,
          capabilities: { streaming: true, resume: false, steer: false, mcpGateway: false, handoff: false, structuredOutput: false },
        }),
        spawn: async (req) => {
          seenTimeoutMs = req.timeoutMs;
          lastPrompt = req.prompt;
          return { runId: req.runId, externalId: null, status: "succeeded", output: "ok", exitCode: 0 };
        },
        resume: async (runId) => ({ runId, externalId: null, status: "failed", output: "", exitCode: 1 }),
        steer: async () => ({ accepted: false }),
        interrupt: async () => ({ interrupted: true }),
      };

      const executors = new ExecutorRegistry();
      executors.register(fakeAdapter);
      await executors.probeAll();

      const chatRunner = new MainChatRunner({
        home: dir,
        chatStore,
        chatBus,
        service,
        executors,
      });

      try {
        // 1. Regular chat turn must not pass any artificial timeoutMs
        chatRunner.send({ text: "帮我解释一下这个设计原则", executorId: "no-timeout-exec" });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(seenTimeoutMs, undefined, "Main Chat should not impose an artificial timeoutMs by default");

        // 2. Natural-language MR/PR review URL flows straight to Chief-of-Staff LLM with
        // semantic delegation guidance (`timo_delegate_task(mode: "review")`), never brittle regex routing.
        const reviewRes = chatRunner.send({
          text: "帮我review: https://code.example.com/org/demo-repo/codereview/31525692",
          executorId: "no-timeout-exec",
        });
        assert.equal(reviewRes.kind, "chat");
        await new Promise((r) => setTimeout(r, 40));
        assert.match(lastPrompt, /timo_delegate_task/);
        assert.match(lastPrompt, /mode\s*[:=]\s*"?review\b/);
        assert.match(lastPrompt, /reviewPreset\s*=\s*deliberation/);
        assert.match(lastPrompt, /continueFrom/);
        assert.equal(service.listTasks().length, 0);
      } finally {
        service.close();
      }
    });
  });

  it("TaskRunner provisions an isolated TMPDIR for review tasks, forbids ask_user_question, and cleans up TMPDIR deterministically", async () => {
    await withTempDir(async (dir) => {
      const cfg = defaultConfig({}, dir);
      const { service, db, bus, writer } = TaskService.open(cfg);
      const store = new TaskStore(db);
      const artifacts = ArtifactStore.create(dir);

      let capturedPrompt = "";
      let capturedTmpDir = "";
      let createdScratchFile = "";
      const source = mkdtempSync(join(dir, "source-"));
      writeFileSync(join(source, "sample.txt"), "original");
      const reviewAdapter: ExecutionAdapter = {
        id: "review-exec",
        probe: async () => ({
          id: "review-exec",
          kind: "cli",
          available: true,
          capabilities: { streaming: true, resume: false, steer: false, mcpGateway: false, handoff: false, structuredOutput: false },
        }),
        spawn: async (req) => {
          capturedPrompt = req.prompt;
          capturedTmpDir = req.env?.TMPDIR ?? "";
          assert.equal(req.cwd, capturedTmpDir);
          assert.equal(req.cwd, realpathSync(capturedTmpDir));
          assert.notEqual(req.cwd, source);
          assert.deepEqual(req.review?.sourceDirs, [source]);
          assert.ok(req.prompt.includes(source));
          if (capturedTmpDir) {
            createdScratchFile = join(capturedTmpDir, "mr-clone.txt");
            writeFileSync(createdScratchFile, "temporary clone artifact", "utf8");
          }
          return { runId: req.runId, externalId: null, status: "succeeded", output: "# 评审完成\n一切正常。", exitCode: 0 };
        },
        resume: async (runId) => ({ runId, externalId: null, status: "failed", output: "", exitCode: 1 }),
        steer: async () => ({ accepted: false }),
        interrupt: async () => ({ interrupted: true }),
      };

      const executors = new ExecutorRegistry();
      executors.register(reviewAdapter);
      await executors.probeAll();

      const runner = new TaskRunner({
        store,
        service,
        artifacts,
        writer,
        bus,
        t3: null,
        clientFactory: () => {
          throw new Error("unused");
        },
        pollIntervalMs: 50,
        waitTimeoutMs: 1000,
        runDeadlineMs: cfg.runDeadlineMs,
        executors,
        log: () => undefined,
      });

      try {
        const created = service.createTask({
          requestId: "review-tmpdir-test",
          repos: [{ name: "source", sourcePath: source, baseRef: "HEAD" }],
          kind: "review",
          requestText: "评审 MR 42",
          executorId: "review-exec",
        });
        await runner.runOnce();
        const detail = service.getTask(created.taskId);
        assert.equal(detail.status, "completed");
        assert.ok(capturedPrompt.includes("ask_user_question"), "review prompt must explicitly forbid ask_user_question");
        assert.match(capturedPrompt, /材料内部一致.*不能证明数据完整/);
        assert.match(capturedPrompt, /反查每个解释/);
        assert.ok(capturedTmpDir.length > 0, "review worker must receive isolated TMPDIR");
        assert.ok(capturedPrompt.includes(capturedTmpDir), "review prompt must point worker to $TMPDIR");
        assert.equal(existsSync(createdScratchFile), false, "scratch files inside $TMPDIR must be auto-cleaned");
        assert.equal(existsSync(capturedTmpDir), false, "isolated review TMPDIR must be removed after completion");
      } finally {
        service.close();
      }
    });
  });

  it("TaskRunner dispatches new tasks concurrently while a long task is running AND Watchdog scans live in-flight tasks", async () => {
    await withTempDir(async (dir) => {
      const cfg = defaultConfig({}, dir);
      const { service, db, bus, writer } = TaskService.open(cfg);
      const store = new TaskStore(db);
      const artifacts = ArtifactStore.create(dir);

      let releaseSlowTask: (() => void) | null = null;
      let slowStartedAt = 0;
      let fastCompletedAt = 0;
      const watchdogSignals: Array<{ taskId: string; kind: string }> = [];
      const unsub = bus.on("watchdog_signal", (ev) => {
        const pay = ev.payload as { kind?: string } | null;
        watchdogSignals.push({ taskId: ev.taskId, kind: pay?.kind ?? "unknown" });
      });

      const adapter: ExecutionAdapter = {
        id: "concurrent-exec",
        probe: async () => ({
          id: "concurrent-exec",
          kind: "cli",
          available: true,
          capabilities: { streaming: true, resume: false, steer: false, mcpGateway: false, handoff: false, structuredOutput: false },
        }),
        spawn: async (req) => {
          if (req.prompt.includes("SLOW_TASK")) {
            slowStartedAt = Date.now();
            await new Promise<void>((resolve) => {
              releaseSlowTask = resolve;
            });
            return { runId: req.runId, externalId: null, status: "succeeded", output: "slow done", exitCode: 0 };
          }
          await new Promise((r) => setTimeout(r, 15));
          fastCompletedAt = Date.now();
          return { runId: req.runId, externalId: null, status: "succeeded", output: "fast done", exitCode: 0 };
        },
        resume: async (runId) => ({ runId, externalId: null, status: "failed", output: "", exitCode: 1 }),
        steer: async () => ({ accepted: false }),
        interrupt: async () => {
          releaseSlowTask?.();
          return { interrupted: true };
        },
      };

      const executors = new ExecutorRegistry();
      executors.register(adapter);
      await executors.probeAll();

      const runner = new TaskRunner({
        store,
        service,
        artifacts,
        writer,
        bus,
        t3: null,
        clientFactory: () => {
          throw new Error("unused");
        },
        pollIntervalMs: 40,
        waitTimeoutMs: 1000,
        runDeadlineMs: 0,
        concurrency: 3,
        executors,
        watchdog: { stallThresholdMs: 70, cooldownMs: 5_000 },
        log: () => undefined,
      });

      runner.start();
      try {
        const slow = service.createTask({
          requestId: "p0-slow-task",
          kind: "review",
          requestText: "SLOW_TASK long running analysis",
          executorId: "concurrent-exec",
        });

        // Wait until slow task is actively running
        for (let i = 0; i < 30 && slowStartedAt === 0; i += 1) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(slowStartedAt > 0, "slow task must start promptly");

        // Now create fast task WHILE slow task is still running!
        const fast = service.createTask({
          requestId: "p0-fast-task",
          kind: "review",
          requestText: "FAST_TASK quick check",
          executorId: "concurrent-exec",
        });

        // Fast task must complete WHILE slow task is still in-flight (not head-of-line blocked!).
        for (let i = 0; i < 40 && service.getTask(fast.taskId).status !== "completed"; i += 1) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(service.getTask(fast.taskId).status, "completed", "fast task MUST finish while slow task is still running");
        assert.equal(service.getTask(slow.taskId).status, "running", "slow task should still be running");
        assert.ok(fastCompletedAt >= slowStartedAt);

        // Watchdog independent timer MUST detect stall on slow task WHILE it is still running!
        for (let i = 0; i < 40 && watchdogSignals.length === 0; i += 1) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(
          watchdogSignals.some((s) => s.taskId === slow.taskId && s.kind === "stall"),
          "Watchdog MUST emit stall signal while slow task is still running",
        );

        (releaseSlowTask as (() => void) | null)?.();
        await runner.stop(2000);
      } finally {
        unsub();
        await runner.stop(1000);
        service.close();
      }
    });
  });
});

describe("review attachment isolation", () => {
  it("rejects oversized, redirected, or symlinked attachments and metadata", async () => {
    await withTempDir(home => {
      const attachments = new AttachmentStore(home);
      const save = () => attachments.saveBase64({ name: "sample.png", mimeType: "image/png", dataBase64: TINY_PNG_BASE64 });
      const selected = save();
      const other = save();
      const meta = join(attachments.dir, selected.id + ".meta.json");
      assert.equal(attachments.captureReview(Array(9).fill(selected.id)), null);
      truncateSync(selected.filePath, MAX_ATTACHMENT_BYTES + 1);
      assert.equal(attachments.captureReview([selected.id]), null);
      rmSync(selected.filePath);
      symlinkSync(other.filePath, selected.filePath);
      assert.equal(attachments.captureReview([selected.id]), null);
      writeFileSync(meta, JSON.stringify({ ...selected, filePath: other.filePath }));
      assert.equal(attachments.captureReview([selected.id]), null);
      rmSync(meta);
      symlinkSync(join(attachments.dir, other.id + ".meta.json"), meta);
      assert.equal(attachments.captureReview([selected.id]), null);
    });
  });

  for (const mode of ["后台", "会审", "changed"] as const) {
    it(`stages only selected materials in each review cwd and cleans them up: ${mode}`, async () => {
      await withTempDir(async home => {
        const opened = TaskService.open(defaultConfig({}, home));
        const { service, db } = opened;
        const chatStore = new ChatStore(db);
        const attachments = new AttachmentStore(home);
        const chatBus = new ChatStreamBus();
        const gateway = new CapabilityMcpGateway({ service });
        registerChiefTools(gateway, { service, chatStore, chatBus });
        await gateway.start();
        const selected = attachments.saveBase64({ name: "示例.png", mimeType: "image/png", dataBase64: TINY_PNG_BASE64 });
        const ignored = attachments.saveBase64({ name: "ignored.png", mimeType: "image/png", dataBase64: TINY_PNG_BASE64 });
        const log = attachments.saveBase64({ name: "sample.log", mimeType: "text/plain", dataBase64: Buffer.from("F42 token=sample-secret").toString("base64") });
        const executors = new ExecutorRegistry();
        const chat = new MainChatRunner({ home, service, chatStore, attachments, chatBus, executors, mcpGateway: gateway });
        const captures: Array<{ cwd: string; prompt: string; files: string[]; image: Buffer; permissions: number }> = [];
        let chiefPrompt = "";
        const delegated: string[] = [];
        executors.register({
          id: "opencode",
          async probe() { return { id: "opencode", kind: "cli", available: true, capabilities: {} }; },
          async spawn(req) {
            if (!req.review) {
              chiefPrompt = req.prompt;
              const args = { mode: "review", requestText: "分析所选资料", ...(mode === "会审" ? { reviewPreset: "deliberation" } : {}) };
              for (let attempt = 0; attempt < 2; attempt++) {
                const response = await fetch(req.mcpGatewayUrl + "/call", {
                  method: "POST", headers: { "content-type": "application/json" },
                  body: JSON.stringify({ tool: "timo_delegate_task", args }),
                });
                const result = await response.json() as { data: { taskId: string } };
                delegated.push(result.data.taskId);
              }
              return { runId: req.runId, status: "succeeded", externalId: null, exitCode: 0, output: "分析已安排" };
            }
            const dir = join(req.cwd, readdirSync(req.cwd)[0]!);
            const imagePath = join(dir, "file-1.png");
            captures.push({ cwd: req.cwd, prompt: req.prompt, files: readdirSync(dir).sort(),
              image: readFileSync(imagePath), permissions: statSync(imagePath).mode & 0o777 });
            return { runId: req.runId, status: "succeeded", externalId: null, exitCode: 0, output: "检查完成" };
          },
          async resume() { throw new Error("unexpected resume"); },
          async steer() { return { accepted: false }; },
          async interrupt() { return { interrupted: false }; },
        });
        await executors.probeAll();
        const runner = new TaskRunner({
          ...opened, store: new TaskStore(db), artifacts: ArtifactStore.create(home), attachments, executors,
          t3: null, clientFactory: async () => { throw new Error("unused"); }, pollIntervalMs: 10, waitTimeoutMs: 10,
          runDeadlineMs: 0, watchdog: null, log() {},
        });
        try {
          assert.throws(() => chat.send({ text: "检查附件", attachmentIds: ["missing"] }), /附件不可用/);
          assert.equal(chatStore.list().length, 0);
          const done = new Promise<void>(resolve => {
            const off = chatBus.subscribe(frame => {
              if (frame.event === "chat_done") { off(); resolve(); }
            });
          });
          const sent = chat.send({ text: mode === "会审" ? "请小队审议附件" : "请帮我分析附件",
            executorId: "opencode", attachmentIds: [selected.id, log.id] });
          assert.equal(sent.kind, "chat");
          await done;
          assert.equal(chatStore.get(sent.assistantMessage.messageId)?.status, "done");
          assert.match(chiefPrompt, /F42/);
          assert.doesNotMatch(chiefPrompt, /sample-secret|ignored.png/);
          const taskId = delegated[0];
          assert.ok(taskId);
          assert.deepEqual(delegated, [taskId, taskId]);
          assert.deepEqual(chatStore.list().filter(m => m.role === "task_card").map(m => m.taskId), [taskId]);
          assert.equal(service.getTask(taskId).requestText, "分析所选资料");
          if (mode === "changed") writeFileSync(log.filePath, Buffer.alloc(log.sizeBytes, 65));
          for (let i = 0; i < 6; i++) await runner.runOnce();
          assert.equal(service.getTask(taskId).status, mode === "changed" ? "failed" : "completed");
          assert.equal(captures.length, mode === "changed" ? 0 : mode === "会审" ? 6 : 1);
          assert.equal(new Set(captures.map(c => c.cwd)).size, captures.length);
          for (const capture of captures) {
            assert.equal(existsSync(capture.cwd), false);
            assert.equal(capture.permissions, 0o400);
            assert.deepEqual(capture.files, ["file-1.png", "file-2.log"]);
            assert.deepEqual(capture.image, Buffer.from(TINY_PNG_BASE64, "base64"));
            assert.ok(capture.prompt.includes(capture.cwd + "/inputs-"));
            assert.match(capture.prompt, /file-1.png/);
            assert.match(capture.prompt, /F42/);
            assert.doesNotMatch(capture.prompt, /sample-secret|ignored.png/);
            assert.equal(capture.prompt.includes(attachments.dir), false);
          }
          assert.ok(existsSync(selected.filePath) && existsSync(ignored.filePath));
        } finally {
          await chat.shutdown();
          await runner.stop();
          await gateway.close();
          service.close();
        }
      });
    });
  }
});
