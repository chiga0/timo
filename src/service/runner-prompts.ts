import type { ArtifactStore } from "../store/artifacts.js";
import type { TaskStore } from "../store/tasks.js";
import type { SettingsStore } from "../settings.js";
import type { SkillRegistry } from "../skills/registry.js";
import type { PreparedWorkspace } from "../workspace/manager.js";
import { serializeHandoffCapsule, type HandoffCapsule } from "../workspace/handoff.js";
import { assembleTaskContext, formatAssembledContext } from "../knowledge/context.js";
import { buildPrompt } from "../adapters/t3.js";
import type { MemoryStore } from "../memory/store.js";

/**
 * Pure prompt builders and stream telemetry extractors for `TaskRunner`.
 * Extracted from `runner.ts` to keep orchestration decoupled from prompt assembly
 * and JSON/usage parsing.
 */
export function buildNativeAdapterPrompt(deps: {
  store: TaskStore;
  artifacts: ArtifactStore;
  settingsStore?: SettingsStore;
  skillRegistry?: SkillRegistry;
  memoryStore?: MemoryStore;
  deferredResumeBlock?: string;
  taskId: string;
  workspace: PreparedWorkspace | null;
  generation?: number;
  reviewTmpDir?: string;
}): string {
  const { store, artifacts, settingsStore, skillRegistry, memoryStore, deferredResumeBlock, taskId, workspace, generation = 1, reviewTmpDir } = deps;
  const view = store.view(taskId);
  if (!view) return "";
  if (view.task.kind === "sse_log") {
    const input = artifacts.get(view.task.artifactPath);
    return buildPrompt({
      taskId,
      digest: view.task.inputDigest,
      logText: input ? new TextDecoder().decode(input) : "",
    });
  }
  if (view.task.kind === "assistant_chat" || view.task.kind === "review") {
    const settings = settingsStore?.load();
    const skills = skillRegistry?.list(settings);
    const repoPaths = view.task.repos.map((r) => r.sourcePath);
    const repoNames = view.task.repos.map((r) => r.name);
    const settingsBlock = settings
      ? formatAssembledContext(
          assembleTaskContext(settings, repoPaths, {
            skills,
            target: view.task.kind === "review" ? "task" : "chat",
            repoNames,
          }),
        )
      : "";
    if (view.task.kind === "review") {
      const memoryBlock = memoryStore?.buildIndexPromptSection({ currentTaskId: taskId, readOnly: true }) ?? "";
      return [
        settingsBlock,
        memoryBlock,
        store.getEvidence(taskId, "coordinatedReview") ? "Use timo_ask_coordinator for the shared brief and prior answers when available. Only if a human choice is essential, call with needsDecision:true and stop the turn when waiting. Never request authorization through a clarification." : "",
        store.getEvidence(taskId, "reviewAnswers") ? `Clarifications (not authorization): ${JSON.stringify(store.getEvidence(taskId, "reviewAnswers"))}` : "",
        `Read-only Analysis Task ${taskId} (Brief v${view.briefVersion}, Generation g${generation})`,
        `Goal: ${view.brief.goal}`,
        `Must:\n${view.brief.must.map((m) => `- ${m}`).join("\n")}`,
        `Must Not:\n${view.brief.mustNot.map((m) => `- ${m}`).join("\n")}`,
        repoPaths.length > 0 ? `Read-only Context Folders:\n${view.task.repos.map((r) => `- ${r.name}: ${r.sourcePath}`).join("\n")}` : "",
        deferredResumeBlock ?? "",
        reviewTmpDir
          ? `Scratch Directory ($TMPDIR): ${reviewTmpDir} — place any temporary git clone, worktree, or scratch files inside $TMPDIR; Timo automatically cleans up this directory when the task finishes.`
          : "",
        "You are a non-interactive background worker. Do not call interactive tools such as ask_user_question. Perform read-only analysis and return the complete Markdown report in the user’s language. Cite the materials used and state any missing evidence or permissions. List any recommended external changes in the report for the user to decide.",
        "This task permits no changes to source material, existing local directories, or external systems. Use only the designated scratch directory for temporary files.",
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    return [
      settingsBlock,
      `User Request: ${view.brief.goal}`,
      "Respond directly, concisely, and helpfully in the user's language. Do NOT modify any local repositories unless explicitly asked; you may use MCP workspace tools if the user asks to inspect or register folders.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const repoLines = (workspace?.repos ?? []).map(
    (repo) => `- ${repo.name}: path=${repo.worktreePath} branch=${repo.branch} baseRef=${repo.baseRef} baseSha=${repo.baseSha}`,
  );
  const capsule = generation > 1 ? store.getEvidence<HandoffCapsule>(taskId, `handoffCapsule:g${generation}`) : undefined;
  const capsuleBlock = capsule
    ? `[Handoff Capsule g${capsule.fromGeneration} -> g${capsule.toGeneration} (${capsule.fromExecutor} -> ${capsule.toExecutor})]\n${serializeHandoffCapsule(capsule)}`
    : "";
  const settings = settingsStore?.load();
  const skills = skillRegistry?.list(settings);
  const settingsBlock = settings
    ? formatAssembledContext(
        assembleTaskContext(
          settings,
          view.task.repos.map((r) => r.sourcePath),
          { skills, target: "task", repoNames: view.task.repos.map((r) => r.name) },
        ),
      )
    : "";
  const memoryBlock = memoryStore?.buildIndexPromptSection({ currentTaskId: taskId, readOnly: true }) ?? "";
  return [
    settingsBlock,
    memoryBlock,
    `Task ${taskId} (Brief v${view.briefVersion}, Generation g${generation})`,
    "最终汇报使用用户的语言，先用简短结论说明改了什么、实际检查结果、是否仍有阻塞和是否需要用户操作。不要在正文重复任务编号、执行代次、运行编号、长分支名、完整 SHA 或本机绝对路径；这些技术依据由控制面单独提供。用户明确要求时再给出。不要把中间推理、工具协议或原始报错当成最终结论。",
    `Goal: ${view.brief.goal}`,
    `Must:\n${view.brief.must.map((m) => `- ${m}`).join("\n")}`,
    `Must Not:\n${view.brief.mustNot.map((m) => `- ${m}`).join("\n")}`,
    repoLines.length > 0 ? `Worktrees:\n${repoLines.join("\n")}` : "",
    capsuleBlock,
    deferredResumeBlock ?? "",
    "Headless Execution Rule: You are running in a non-interactive background worker. NEVER call interactive prompting tools such as ask_user_question; make sound engineering decisions within the brief and commit cleanly.",
    "Hard Safety Boundary: NEVER write, edit, or temporarily mutate any file outside the assigned worktree(s) above (never touch ~/.timo, ~/.codex, ~/.qwen, ~/.claude, or the original repo checkout). Use ephemeral mkdtemp directories for all tests and verification. Never introduce internal/non-public platform codenames, personal absolute paths, or real credentials into source, tests, or docs.",
    "Commit your changes cleanly inside each modified worktree before finishing.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function extractJsonObject(text: string | undefined): unknown {
  if (!text) return undefined;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/g;
  for (const match of text.matchAll(fenced)) {
    const parsed = tryParse(match[1]);
    if (parsed !== undefined) return parsed;
  }
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first === -1 || last <= first) return undefined;
  return tryParse(text.slice(first, last + 1));
}

/**
 * Extracts normalized input/output token counts from executor stream event data
 * (supports Qwen `{ usage: { input_tokens, output_tokens } }`, OpenAI `prompt_tokens`/`completion_tokens`,
 * Codex flat `{ input_tokens, output_tokens }`, and Pi `{ usage: { input, output } }`).
 */
export function extractTokenUsage(data: unknown): { inputTokens: number; outputTokens: number } | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const obj = data as Record<string, unknown>;
  const src =
    obj.usage && typeof obj.usage === "object" && !Array.isArray(obj.usage)
      ? (obj.usage as Record<string, unknown>)
      : obj;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const input = num(src.input_tokens) ?? num(src.prompt_tokens) ?? num(src.inputTokens) ?? num(src.input);
  const output = num(src.output_tokens) ?? num(src.completion_tokens) ?? num(src.outputTokens) ?? num(src.output);
  if (input === null && output === null) return null;
  if ((input ?? 0) === 0 && (output ?? 0) === 0) return null;
  return { inputTokens: input ?? 0, outputTokens: output ?? 0 };
}

function tryParse(text: string | undefined): unknown {
  if (!text) return undefined;
  try {
    const value = JSON.parse(text);
    return typeof value === "object" && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}
