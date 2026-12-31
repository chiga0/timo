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
  const evidence = "以用户原始材料为准，区分实测事实和建议门槛。备选方案不能当成已经发生的事实。核对数字的来源、分母与指标含义，不得把不同指标合并或互换。";
  const proposal = "独立提出方案，说明关键依据、风险和验证方法。" + evidence;
  const audit = "审查对方提案。给出影响最大的反例、影响与可验证的修正，区分阻塞与偏好。无问题时说明检查范围。" + evidence;
  const steps: ReviewStep[] = [
    { id: "proposal-A", executorId: a, requestText: "优先考虑最小改动和快速交付。" + proposal },
    { id: "proposal-B", executorId: b, requestText: "优先考虑长期可靠性和故障恢复。" + proposal },
    { id: "A-reviews-B", executorId: a, dependsOn: ["proposal-B"], requestText: audit },
    { id: "B-reviews-A", executorId: b, dependsOn: ["proposal-A"], requestText: audit },
    {
      id: "revision", executorId: a, dependsOn: ["proposal-A", "proposal-B", "A-reviews-B", "B-reviews-A"],
      requestText: "修订两案，概括互审意见的采纳或驳回理由，保留关键分歧和未核实假设。" + evidence,
    },
    {
      id: "decision", executorId: judge, dependsOn: ["revision", "A-reviews-B", "B-reviews-A", "proposal-A", "proposal-B"],
      requestText: "先独立核对原始材料，再检查互审意见。其他步骤的结论不能充当独立证据，舍弃无法核实的推算。只向用户交付符合原要求的最终答案，逐项覆盖用户问题，保留影响决策的风险，不复述互审过程，不宣称已执行或已达最优。" + evidence,
    },
  ];
  return Object.assign(steps, { [deliberation]: true });
}
