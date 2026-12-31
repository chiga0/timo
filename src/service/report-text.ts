import { redactLogText } from "../platform/adapter.js";

/** Clean the entire report before truncating it for another executor or a later task. */
export function cleanReportText(value: string): string {
  return redactLogText(value).text.replace(/https?:\/\/[^\s/]+\/mcp\/[^\s"'<>]+/gi, "[已隐藏工具地址]");
}

/** Match a complete instruction, not a number inside an example, title or earlier task. */
export function reportLimit(goal: string, scope: "report" | "step" = "report"): number | undefined {
  const request = goal.split(/\n\n(?:前次任务|## 用户随消息)/u, 1)[0]!;
  const limits = new Set<number>();
  const subject = scope === "step" ? /^(?:每步|每一步|每个步骤|各步骤)/u
    : /^(?:最终)?(?:报告|结论|答复|回复|正文|输出|全文|结果|字数)/u;
  for (const line of proseLines(request)) {
    if (/不计|不含|除外|不算|不包括|字数不限|不限字数/u.test(line)) return;
    for (const clause of line.split(/[。；，！？,.!?;]/u)) {
      const name = clause.trim().match(subject);
      if (!name) continue;
      const rest = clause.trim().slice(name[0].length).trim();
      const match = rest.match(/^(?:不超过|最多|限|控制在)\s*([1-9]\d{0,4})\s*字(?:以内|内)?$/u)
        ?? rest.match(/^([1-9]\d{0,4})\s*字(?:以内|内)$/u);
      if (match) limits.add(Number(match[1]));
    }
  }
  if (limits.size === 1) return limits.values().next().value;
}

function* proseLines(text: string): Generator<string> {
  let fence = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const marker = line.match(/^`{3,}|^~{3,}/u)?.[0];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      continue;
    }
    if (!fence && !raw.startsWith("    ") && !line.startsWith(">")) yield line;
  }
}

/** Check only self-contained integer statements, never evaluate arbitrary model text. */
export function inconsistentDifference(text: string): boolean {
  let direction: [string, string] | undefined;
  for (const raw of proseLines(text)) {
    const line = raw.replaceAll("−", "-");
    const equation = line.match(/^(?:差额|差值|合计)[:：]\s*([+-]?\d{1,15})\s*([+-])\s*([+-]?\d{1,15})\s*=\s*([+-]?\d{1,15})[。.]?$/u);
    if (equation) {
      const expected = Number(equation[1]) + (equation[2] === "-" ? -1 : 1) * Number(equation[3]);
      if (expected !== Number(equation[4])) return true;
    }
    const heading = line.match(/^(?:核算|差额|差值|计算口径)[（(]([\p{Script=Han}]{1,12})\s*-\s*([\p{Script=Han}]{1,12})[）)]$/u);
    if (heading) {
      direction = heading[1] === heading[2] ? undefined : [heading[1]!, heading[2]!];
      continue;
    }
    if (!line || line.startsWith("#")) direction = undefined;
    if (!direction) continue;
    const total = line.match(/^合计[:：]\s*([\p{Script=Han}]{1,12})\s*([+-]?\d{1,15})[,，]\s*([\p{Script=Han}]{1,12})\s*([+-]?\d{1,15})[,，]\s*差(?:额|值)?\s*([+-]?\d{1,15})[。.]?$/u);
    if (!total || total[1] === total[3]) continue;
    const values = new Map([[total[1]!, Number(total[2])], [total[3]!, Number(total[4])]]);
    const a = values.get(direction[0]), b = values.get(direction[1]);
    if (a !== undefined && b !== undefined && a - b !== Number(total[5])) return true;
  }
  return false;
}
