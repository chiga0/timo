import { reportLimit } from "./report-text.js";
import { resolve } from "node:path";
import type { TaskCoordinator } from "./task-coordinator.js";
import type { ArtifactStore } from "../store/artifacts.js";
import type { TaskStore } from "../store/tasks.js";
import type { SettingsStore } from "../settings.js";
import { formatInvokedSkill, parseSlashSkillInvocation, selectActiveSkills, type SkillRegistry } from "../skills/registry.js";
import type { PreparedWorkspace } from "../workspace/manager.js";
import { formatHandoffPrompt, type HandoffCapsule } from "../workspace/handoff.js";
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
  coordinator?: TaskCoordinator;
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
  const settings = settingsStore?.load();
  const skills = skillRegistry?.list(settings);
  const target = view.task.kind === "assistant_chat" ? "chat" : "task";
  const repoPaths = view.task.repos.map((r) => r.sourcePath);
  // A task may supply its own display name. Only a registered folder can bind repo-scoped skills.
  const sources = new Set(repoPaths.map((path) => path.replace(/\/+$/, "")));
  const repoNames = settings?.folders?.filter((folder) => sources.has(folder.path)).map((folder) => folder.name) ?? [];
  const settingsBlock = settings
    ? formatAssembledContext(assembleTaskContext(settings, repoPaths, { skills, target, repoNames }))
    : "";
  // Recheck current scope and enablement on every handoff. Workers do not have Chief's timo_read_skill tool.
  // Read the original goals instead of parsing the coordinator's localized "总目标…" wrapper.
  const parentId = deps.coordinator?.parentOf(taskId);
  const step = parentId ? deps.coordinator?.children(parentId).find((c) => c.taskId === taskId) : undefined;
  const stepGoal = step?.requestText.trimStart();
  const goal = parentId ? store.view(parentId)?.brief.goal : view.brief.goal;
  const invoked = parseSlashSkillInvocation(stepGoal?.startsWith("/") ? stepGoal : goal ?? "", skills ?? []);
  const full = invoked && selectActiveSkills([invoked.skill], target, repoNames).length > 0
    ? skillRegistry?.readFull(invoked.skill.id, settings)
    : undefined;
  const skillBlock = full?.body && full.skill.filePath === invoked?.skill.filePath &&
    selectActiveSkills([full.skill], target, repoNames).length > 0
    ? formatInvokedSkill(full.skill, full.body)
    : invoked ? "指定 Skill 在当前任务中不可用。请说明限制，不能绕过作用域或假称已使用。" : "";
  if (view.task.kind === "assistant_chat" || view.task.kind === "review") {
    if (view.task.kind === "review") {
      // Only the final answer is subject to the overall cap. A per-step cap can apply separately.
      const deliberation = parentId && store.getEvidence(parentId, "reviewPreset") === "deliberation";
      const finalAnswer = !parentId || (deliberation && step?.id === "decision");
      const overall = finalAnswer && goal ? reportLimit(goal) : undefined;
      const perStep = parentId && goal ? reportLimit(goal, "step") : undefined;
      const outputLimit = overall && perStep ? Math.min(overall, perStep) : overall ?? perStep;
      const memoryBlock = memoryStore?.buildIndexPromptSection({ currentTaskId: taskId, readOnly: true }) ?? "";
      const diagConnectors = (settings?.connections ?? []).filter(
        (c) => c.kind === "diagnostic_cli" && c.command && c.allowedSubcommands?.length,
      );
      const diagBlock = diagConnectors.length > 0
        ? [
            "## 可用的受控只读诊断工具（通过 MCP 工具 timo_run_diagnostic 调用）",
            "不要在沙箱内直接联网执行外部 CLI；请调用 `timo_run_diagnostic(connectorId, args, environment?)` 由宿主网关代理执行。",
            "如果 `timo_run_diagnostic` 返回 `paused: true`，说明正在等待用户在「待我处理」批准生产环境读取授权，请立即简明说明等待批准的查询意图并结束本轮，不要猜测线上结果。",
            ...diagConnectors.map((c) =>
              `- connectorId=${c.id} (${c.name}): command=${c.command}, environment=${c.environment ?? "staging"}, allowedSubcommands=${JSON.stringify(c.allowedSubcommands)}`,
            ),
          ].join("\n")
        : "";
      return [
        settingsBlock,
        skillBlock,
        memoryBlock,
        diagBlock,
        store.getEvidence(taskId, "coordinatedReview") ? [
          "先核对本轮目标、材料和上游意见的原始依据。片段缺少上下文时标为待核实，多人引用同一片段不能证明未展示的逻辑不存在。",
          "仅在需要补充共享简报或先前答复时使用可用的 timo_ask_coordinator。它不提供文件读取。必须由用户选择时才传 needsDecision:true 并在等待时停止，不能通过澄清索取授权。",
        ].join("\n") : "",
        store.getEvidence(taskId, "reviewAnswers") ? `Clarifications (not authorization): ${JSON.stringify(store.getEvidence(taskId, "reviewAnswers"))}` : "",
        `Read-only Analysis Task ${taskId} (Brief v${view.briefVersion}, Generation g${generation})`,
        `Goal: ${view.brief.goal}`,
        `Must:\n${view.brief.must.map((m) => `- ${m}`).join("\n")}`,
        `Must Not:\n${view.brief.mustNot.map((m) => `- ${m}`).join("\n")}`,
        repoPaths.length > 0 ? `Read-only Context Folders:\n${view.task.repos.map((r) => `- ${r.name}: ${resolve(r.sourcePath)}`).join("\n")}` : "",
        deferredResumeBlock ?? "",
        reviewTmpDir && repoPaths.length > 0
          ? `Scratch Directory ($TMPDIR): ${reviewTmpDir} — this is your isolated working directory, not a source checkout. Use absolute context paths with read-only tools. Report missing access instead of requesting write privileges.`
          : "",
        "You are a non-interactive background worker. Do not call interactive tools such as ask_user_question. Perform read-only analysis and return the complete Markdown report in the user’s language. Cite the materials used and state any missing evidence or permissions. List any recommended external changes in the report for the user to decide.",
        "按用户要求的字数和格式输出，优先给出直接结论及必要依据，默认简短。省略内部工具、权限自述、任务编号、协议和未使用的技能。只有缺口确实影响证据时，简要说明对结论的影响。",
        "区分事实、假设和判断。材料内部一致只说明已核对部分相符，不能证明数据完整。核算时统一差额方向，逐个核对等号两侧，分步运算另起算式。用已知条件反查每个解释，剔除与事实或金额不符的推断。缺少独立证据时不得排除遗漏或其他合理原因，说明还需核对的证据。",
        "不得改动源材料、已有目录和外部系统。遵守用户对工具和资料的限制。仅凭题面即可回答时，直接作答，不调用工具，不探查目录或寻找额外文件。只有任务允许且确实需要临时文件时才使用隔离的 TMPDIR。",
        outputLimit ? `用户要求本轮输出总计不超过 ${outputLimit} 字。数字、标点和字母均计入，Markdown 标记、换行和内部空白也计入。先按约 ${Math.max(1, Math.floor(outputLimit * 0.65))} 字组织首稿，给必要依据留余量。除非用户指定格式，直接用短句，不用标题、加粗或表格。避免重复列出同一组数字，保留关键证据和缺口，不添加猜测。`
          : deliberation && !finalAnswer
            ? "当前只做中间分工，最终答复的字数约束留给裁决者。除非用户另有要求，只写三条以内的关键发现和依据，不复述上游报告。" : "",
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    return [
      settingsBlock,
      skillBlock,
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
  const capsuleBlock = capsule ? formatHandoffPrompt(capsule) : "";
  const memoryBlock = memoryStore?.buildIndexPromptSection({ currentTaskId: taskId, readOnly: true }) ?? "";
  return [
    settingsBlock,
    skillBlock,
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
