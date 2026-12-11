import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

/** 验收只继承运行工具必需的环境，不继承业务凭据、登录代理或 Node 注入选项。 */
export function verificationEnvironment(root: string, extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "TZ", "TERM"]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  const home = join(root, ".verification-home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return {
    ...env, ...extra, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", CI: "1",
  };
}

export async function runVerificationCommand(
  command: string, cwd: string, timeoutMs: number, extraEnv: Record<string, string>, signal?: AbortSignal,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  if (signal?.aborted) return { exitCode: null, stdout: "", stderr: "验收已取消", timedOut: false };
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], {
      cwd, env: verificationEnvironment(extraEnv.TIMO_VERIFY_ROOT ?? cwd, extraEnv),
      stdio: ["ignore", "pipe", "pipe"], detached: true,
    });
    let stdout = "", stderr = "", timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const terminate = () => {
      try { if (child.pid) process.kill(-child.pid, "SIGTERM"); } catch { /* 已退出 */ }
      killTimer ??= setTimeout(() => {
        try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* 已退出 */ }
      }, 1_000);
    };
    const timer = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs);
    signal?.addEventListener("abort", terminate, { once: true });
    if (signal?.aborted) terminate();
    const finish = (exitCode: number | null) => {
      clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener("abort", terminate);
      resolve({ exitCode, stdout, stderr, timedOut });
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout = (stdout + chunk).slice(0, 16_000); });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(0, 16_000); });
    child.once("error", (error) => { stderr = `${stderr}\n${error.message}`; finish(1); });
    child.once("close", finish);
  });
}
