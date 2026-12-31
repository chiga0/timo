import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { redactLogText } from "../platform/adapter.js";

const SAFE_COMMAND_RE = /^[a-zA-Z0-9._/@:+-]+$/;
const MAX_ARGS = 64;
const MAX_ARG_BYTES = 4096;
const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

const DESTRUCTIVE_VERBS = new Set([
  "delete", "remove", "rm", "destroy", "drop", "purge",
  "put", "post", "patch", "create", "update", "modify",
  "apply", "set", "write", "upload", "sync", "mv", "cp",
  "chmod", "chown", "exec", "run", "kill", "stop", "restart",
  "reboot", "scale", "drain", "cordon", "taint", "edit", "replace",
]);

/** Validates that a configured CLI command name or path contains no shell metacharacters. */
export function isSafeCommandName(command: string): boolean {
  const trimmed = command.trim();
  return Boolean(trimmed) && SAFE_COMMAND_RE.test(trimmed) && !trimmed.includes("..");
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolves an executable binary from an absolute path or PATH without spawning a shell. */
export function resolveDiagnosticBinary(command: string, pathEnv = process.env.PATH ?? ""): string | null {
  if (!isSafeCommandName(command)) return null;
  const trimmed = command.trim();
  if (isAbsolute(trimmed) || trimmed.includes("/")) {
    return isExecutableFile(trimmed) ? trimmed : null;
  }
  for (const dir of pathEnv.split(":").filter(Boolean)) {
    const candidate = join(dir, trimmed);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Extracts leading positional arguments by skipping common global flags
 * (e.g. `--profile foo`, `--region=cn-hangzhou`) before subcommand words.
 */
function extractLeadingPositionals(args: readonly string[], allowedFirstWords: Set<string>): string[] {
  const positionals: string[] = [];
  let i = 0;
  while (i < args.length) {
    const token = args[i]!;
    if (token.startsWith("-")) {
      if (token.includes("=")) {
        i += 1;
        continue;
      }
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-") && !allowedFirstWords.has(next.toLowerCase())) {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    positionals.push(token);
    i += 1;
  }
  return positionals;
}

/**
 * Validates that arguments represent a read-only subcommand matching the
 * connector's whitelist and containing no destructive/mutating verbs.
 */
export function validateDiagnosticArgs(
  rawArgs: unknown,
  allowedSubcommands: readonly string[],
): { ok: true; args: string[]; matchedPrefix: string } | { ok: false; message: string } {
  if (!Array.isArray(rawArgs) || rawArgs.length === 0) {
    return { ok: false, message: "args must be a non-empty array of strings" };
  }
  if (rawArgs.length > MAX_ARGS) {
    return { ok: false, message: `args exceeds maximum length of ${MAX_ARGS}` };
  }
  const args: string[] = [];
  for (const item of rawArgs) {
    if (typeof item !== "string" || item.includes("\0") || Buffer.byteLength(item, "utf8") > MAX_ARG_BYTES) {
      return { ok: false, message: "each arg must be a valid string within 4096 bytes without NUL" };
    }
    args.push(item);
  }

  const parsedAllowlist = allowedSubcommands
    .map((entry) => entry.trim().split(/\s+/).filter(Boolean))
    .filter((parts) => parts.length > 0);
  if (parsedAllowlist.length === 0) {
    return { ok: false, message: "connector has no allowedSubcommands configured" };
  }
  const allowedFirstWords = new Set(parsedAllowlist.map((parts) => parts[0]!.toLowerCase()));
  const positionals = extractLeadingPositionals(args, allowedFirstWords);
  if (positionals.length === 0) {
    return { ok: false, message: "no subcommand found in diagnostic args" };
  }

  for (const pos of positionals) {
    const lower = pos.toLowerCase();
    if (DESTRUCTIVE_VERBS.has(lower)) {
      return { ok: false, message: `mutating or destructive subcommand '${pos}' is blocked in read-only diagnostic mode` };
    }
  }

  if (positionals[0]!.toLowerCase() === "configure") {
    const second = positionals[1]?.toLowerCase();
    if (second !== "list" && second !== "get") {
      return { ok: false, message: "only 'configure list' or 'configure get' is permitted" };
    }
  }

  const matched = parsedAllowlist.find((parts) =>
    parts.length <= positionals.length &&
    parts.every((word, idx) => word.toLowerCase() === positionals[idx]!.toLowerCase()),
  );
  if (!matched) {
    return {
      ok: false,
      message: `subcommand '${positionals.slice(0, 3).join(" ")}' is not in allowedSubcommands`,
    };
  }

  return { ok: true, args, matchedPrefix: matched.join(" ") };
}

/**
 * Infers the effective target environment. Any explicit `prod` declaration or
 * `prod`-prefixed profile/flag escalates to `"prod"` so Tier 2 approval applies.
 */
export function inferEffectiveEnvironment(
  connectorEnv: "dev" | "staging" | "prod" | undefined,
  requestedEnv: string | undefined,
  args: readonly string[],
): "dev" | "staging" | "prod" {
  if (connectorEnv === "prod" || requestedEnv === "prod") return "prod";
  if (args.some((arg) => /(?:^|[:=/-])prod(?:$|[_.-])/i.test(arg))) {
    return "prod";
  }
  if (requestedEnv === "dev" || requestedEnv === "staging") return requestedEnv;
  return connectorEnv ?? "staging";
}

function truncateRedacted(text: string, maxBytes: number): { text: string; redactedCount: number; truncated: boolean } {
  const cleaned = redactLogText(text);
  const redactedCount = cleaned.redacted ? 1 : 0;
  if (Buffer.byteLength(cleaned.text, "utf8") <= maxBytes) {
    return { text: cleaned.text, redactedCount, truncated: false };
  }
  const buf = Buffer.from(cleaned.text, "utf8").subarray(0, maxBytes);
  return {
    text: `${buf.toString("utf8")}\n...[truncated]`,
    redactedCount,
    truncated: true,
  };
}

export interface DiagnosticExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  redactedCount: number;
  truncated: boolean;
  durationMs: number;
}

/** Executes a validated read-only diagnostic CLI on the host without a shell. */
export async function executeDiagnosticCommand(input: {
  command: string;
  args: readonly string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
}): Promise<DiagnosticExecResult> {
  const binary = resolveDiagnosticBinary(input.command);
  if (!binary) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: `diagnostic binary not found or not executable: ${input.command}`,
      redactedCount: 0,
      truncated: false,
      durationMs: 0,
    };
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const startedAt = Date.now();

  return new Promise<DiagnosticExecResult>((resolvePromise) => {
    execFile(
      binary,
      [...input.args],
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: maxOutputBytes * 4,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (error, stdoutRaw, stderrRaw) => {
        const durationMs = Date.now() - startedAt;
        const out = truncateRedacted(typeof stdoutRaw === "string" ? stdoutRaw : "", maxOutputBytes);
        const err = truncateRedacted(typeof stderrRaw === "string" ? stderrRaw : "", Math.min(8 * 1024, maxOutputBytes));
        const exitCode =
          error && typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code)
            : error
              ? 1
              : 0;
        resolvePromise({
          ok: !error,
          exitCode,
          stdout: out.text,
          stderr: err.text || (!error ? "" : error.message),
          redactedCount: out.redactedCount + err.redactedCount,
          truncated: out.truncated || err.truncated,
          durationMs,
        });
      },
    );
  });
}
