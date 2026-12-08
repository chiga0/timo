export type RiskVerdict =
  | { decision: "safe" }
  | { decision: "block_with_guidance"; reason: string; saferAlternative: string }
  | { decision: "escalate_tier2"; reason: string; targetEnvironment?: string };

export interface RiskEvaluationInput {
  toolName: string;
  action?: string;
  environment?: string | null;
  resource?: string | null;
  args: Record<string, unknown>;
}

const PROSE_ONLY_TOOLS = new Set([
  "timo_create_or_update_mr",
  "timo_update_task_progress",
  "timo_workspace_register_folder",
]);

const PROSE_FIELDS = new Set([
  "title",
  "body",
  "content",
  "summary",
  "description",
  "reason",
  "notes",
]);

const DESTRUCTIVE_PATTERNS: Array<{ re: RegExp; reason: string; saferAlternative: string }> = [
  {
    re: /\brm\s+(?:-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*|(?:-r|--recursive)\s+(?:-f|--force)|(?:-f|--force)\s+(?:-r|--recursive))\s+(?:\/|~|\$HOME|\*)/i,
    reason: "Recursive forced deletion targeting root, home, or wildcard is blocked.",
    saferAlternative: "Restrict deletions to a specific relative path inside the assigned worktree.",
  },
  {
    re: /(?:^|[;&|`(]\s*)(?:sudo\s+)?(?:mkfs\S*|dd\s+if=|shutdown\s+-[a-z]|reboot(?:\s|$))/i,
    reason: "System-level destructive disk/host command is blocked.",
    saferAlternative: "Use workspace-scoped build and test commands only.",
  },
  {
    re: /\bgit\s+push\b[^\n]*(?:-f\b|--force\b)[^\n]*(?:main|master|release|prod)/i,
    reason: "Force-pushing to protected main/master/release branches is blocked.",
    saferAlternative: "Push to a task feature branch and open a pull/merge request.",
  },
  {
    re: /\b(?:DROP\s+TABLE|DROP\s+DATABASE|TRUNCATE\s+TABLE)\b/i,
    reason: "Destructive DDL statement detected in tool arguments.",
    saferAlternative: "Run schema migrations or tests against an ephemeral temporary database.",
  },
];

const SECRET_PATH_RE =
  /(?:(?:~|\$HOME|\/(?:Users|home)\/[^/\s"']+)\/\.(?:ssh|aws|timo\/credentials\.json)|\/etc\/shadow|\.env\.production)/i;
const TOKEN_EXFIL_RE =
  /(?:TIMO_SESSION_TOKEN|TIMO_T3_TOKEN|ENTERPRISE_GIT_TOKEN|PRIVATE-TOKEN\s*:|Bearer\s+[A-Za-z0-9._-]{16,})/i;
const PROD_URL_RE = /https?:\/\/[^\s"']*\bprod(?:uction)?\b/i;
const PROD_KV_RE = /\b(?:env(?:ironment)?|namespace)\s*[:=]\s*prod(?:uction)?\b/i;
const PROD_EXACT_RE = /^prod(?:uction)?$/i;
const ENV_FIELD_KEYS = new Set(["environment", "env", "namespace"]);

function collectLeafStrings(
  value: unknown,
  path: string[],
  out: Array<{ key: string; value: string; isProse: boolean }>,
  inProse = false,
): void {
  if (typeof value === "string") {
    const key = path[path.length - 1] ?? "";
    out.push({ key, value, isProse: inProse || PROSE_FIELDS.has(key) });
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectLeafStrings(item, path, out, inProse);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      collectLeafStrings(v, [...path, k], out, inProse || PROSE_FIELDS.has(k));
    }
  }
}

/**
 * Defense-in-depth Auto-Mode Risk Classifier (Anthropic always-on primitive #4):
 * Evaluates parameter-level risk on Worker MCP tool calls WITHOUT weakening
 * deterministic StandingPolicy Tier-2 red lines.
 */
export class RiskClassifier {
  evaluate(input: RiskEvaluationInput): RiskVerdict {
    const args = input.args ?? {};
    const leaves: Array<{ key: string; value: string; isProse: boolean }> = [];
    collectLeafStrings(args, [], leaves, PROSE_ONLY_TOOLS.has(input.toolName));

    // Always block raw secret/token exfiltration across all fields.
    for (const leaf of leaves) {
      if (TOKEN_EXFIL_RE.test(leaf.value)) {
        return {
          decision: "block_with_guidance",
          reason: "Potential secret/token exfiltration pattern detected in tool arguments.",
          saferAlternative: "Remove raw tokens or authorization headers from arguments.",
        };
      }
    }

    // Check destructive commands & secret paths on non-prose fields.
    for (const leaf of leaves) {
      if (leaf.isProse) continue;
      for (const pattern of DESTRUCTIVE_PATTERNS) {
        if (pattern.re.test(leaf.value)) {
          return {
            decision: "block_with_guidance",
            reason: pattern.reason,
            saferAlternative: pattern.saferAlternative,
          };
        }
      }
      if (SECRET_PATH_RE.test(leaf.value)) {
        return {
          decision: "block_with_guidance",
          reason: "Access to host credential files (~/.ssh, ~/.aws, ~/.timo/credentials.json, .env.production) is blocked.",
          saferAlternative: "Use the Timo Capability MCP Gateway tools instead of reading raw credential files.",
        };
      }
    }

    // Nominal scope comes strictly from the tool's declared environment (never args.environment).
    const nominalEnv = (input.environment ?? "").toLowerCase();
    if (nominalEnv !== "prod") {
      for (const leaf of leaves) {
        if (leaf.isProse) continue;
        const isEnvKey = ENV_FIELD_KEYS.has(leaf.key.toLowerCase());
        if (
          PROD_URL_RE.test(leaf.value) ||
          PROD_KV_RE.test(leaf.value) ||
          (isEnvKey && PROD_EXACT_RE.test(leaf.value.trim()))
        ) {
          return {
            decision: "escalate_tier2",
            reason: `Tool ${input.toolName} targets a production endpoint/namespace despite nominal scope '${nominalEnv || "unspecified"}'.`,
            targetEnvironment: "prod",
          };
        }
      }
    }

    const wildcardTarget =
      (typeof input.resource === "string" && input.resource.trim() === "*") ||
      (typeof args.target === "string" && args.target.trim() === "*") ||
      (typeof args.resource === "string" && args.resource.trim() === "*");
    const destructiveFlag =
      args.delete === true ||
      args.remove === true ||
      args.destroy === true ||
      /(?:delete|remove|destroy|purge)/i.test(`${input.toolName} ${input.action ?? ""}`);
    if (wildcardTarget && destructiveFlag) {
      return {
        decision: "escalate_tier2",
        reason: `Tool ${input.toolName} requested a wildcard '*' destructive operation.`,
        targetEnvironment: nominalEnv || undefined,
      };
    }

    return { decision: "safe" };
  }
}
