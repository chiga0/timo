import { isReviewTeam } from "../settings.js";
import type { ReviewStep } from "./task-coordinator.js";
import { InvalidInputError } from "./task-service.js";

// Internal marker so a custom DAG with the same step ids keeps its normal combined report.
export const deliberation = Symbol("deliberation");

export function resolveReviewSteps(
  input: { reviewPreset?: unknown; teamExecutors?: unknown; steps?: unknown },
  defaultTeam?: string[],
): unknown {
  if (input.reviewPreset === undefined && input.teamExecutors === undefined) return input.steps;
  if (input.reviewPreset !== "deliberation" || input.steps !== undefined) {
    throw new InvalidInputError("会审需要 reviewPreset=deliberation，不能与自定义 steps 同时使用");
  }
  const team = input.teamExecutors === undefined ? defaultTeam : input.teamExecutors;
  if (team !== undefined && !isReviewTeam(team)) {
    throw new InvalidInputError("teamExecutors 需要两名原生提案代理，可另指定一名裁决代理");
  }
  const [a, b, judge] = team ?? [];
  const proposal = "独立提出方案，说明关键依据、风险和验证方法。";
  const audit = "审查对方提案。给出影响最大的反例、影响与可验证的修正，区分阻塞与偏好。无问题时说明检查范围。";
  const steps: ReviewStep[] = [
    { id: "proposal-A", executorId: a, requestText: "优先考虑最小改动和快速交付。" + proposal },
    { id: "proposal-B", executorId: b, requestText: "优先考虑长期可靠性和故障恢复。" + proposal },
    { id: "A-reviews-B", executorId: a, dependsOn: ["proposal-B"], requestText: audit },
    { id: "B-reviews-A", executorId: b, dependsOn: ["proposal-A"], requestText: audit },
    {
      id: "revision", executorId: a, dependsOn: ["proposal-A", "proposal-B", "A-reviews-B", "B-reviews-A"],
      requestText: "修订两案，概括互审意见的采纳或驳回理由，保留关键分歧和未核实假设。",
    },
    {
      id: "decision", executorId: judge, dependsOn: ["revision", "A-reviews-B", "B-reviews-A", "proposal-A", "proposal-B"],
      requestText: "只向用户给出推荐与依据、下一步及尚未解决的风险。核实互审意见是否已处理，证据不足须说明，不宣称已执行或已达最优。",
    },
  ];
  return Object.assign(steps, { [deliberation]: true });
}
