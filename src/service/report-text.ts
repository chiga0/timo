import { redactLogText } from "../platform/adapter.js";

/** Clean the entire report before truncating it for another executor or a later task. */
export function cleanReportText(value: string): string {
  return redactLogText(value).text.replace(/https?:\/\/[^\s/]+\/mcp\/[^\s"'<>]+/gi, "[已隐藏工具地址]");
}
