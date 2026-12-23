import { redactLogText } from "../platform/adapter.js";

/** Clean the entire report before truncating it for another executor or a later task. */
export function cleanReportText(value: string): string {
  return redactLogText(value).text.replace(/https?:\/\/[^\s/]+\/mcp\/[^\s"'<>]+/gi, "[已隐藏工具地址]");
}

/** Only enforce unambiguous whole-report limits. A title, example or attachment may have its own limit. */
export function reportLimit(goal: string): number | undefined {
  const request = goal.split(/\n\n(?:前次任务|## 用户随消息)/u, 1)[0]!;
  if (/不计|不含|除外|不算|不包括|字数不限|不限字数/u.test(request)) return;
  const limits = new Set<number>();
  for (const clause of request.split(/[。；，！？\n,.!?;]/u)) {
    const match = clause.trim().match(/^(?:最终)?(?:报告|结论|答复|回复|正文|输出|全文|结果|字数)\s*(?:不超过|最多|限|控制在)\s*([1-9]\d{0,4})\s*字(?:以内|内)?$/u);
    if (match) limits.add(Number(match[1]));
  }
  if (limits.size === 1) return limits.values().next().value;
}
