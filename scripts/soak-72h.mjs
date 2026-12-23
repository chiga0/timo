// Node 24+. 在私有测试目录设置 TIMO_SOAK_DIR，指定 TIMO_SOAK_URL 和 TIMO_SOAK_TOKEN。
// launchd: RunAtLoad + KeepAlive { SuccessfulExit: false }，执行 node /绝对路径/soak-72h.mjs --watch。
// 或 StartInterval=60 配合 --once。终态退出码 0 表示停止采样，验收结论以 checkpoint.json 的 status 为准。
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const MINUTE = 60_000;
const WINDOW = 72 * 60 * MINUTE;
const MAX_GAP = 90_000;
const TASKS = "/api/tasks?status=failed&archived=all&limit=200";
const iso = ms => new Date(ms).toISOString();

function configuration(env) {
  const { TIMO_SOAK_URL: url, TIMO_SOAK_TOKEN: token, TIMO_SOAK_DIR: dir } = env;
  const match = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/?$/.exec(url ?? "");
  const port = Number(match?.[2]);
  if (!match || port > 65535 || port === 8790) throw Error("请指定独立测试实例的本机 HTTP 端口，禁止默认端口 8790");
  if (!token || !/^[!-~]+$/.test(token) || !dir || !isAbsolute(dir)) throw Error("需要测试令牌和绝对输出目录");
  return { host: match[1] === "[::1]" ? "::1" : match[1], port, token, dir, url: url.replace(/\/$/, "") };
}

// 仅请求固定 API。不走重定向，不保存响应正文、报错原文、任务内容或认证信息。
function request({ host, port, token }, path, parse) {
  return new Promise(resolve => {
    const signal = AbortSignal.timeout(10_000);
    const req = get({ host, port, path, agent: false, signal, headers: { authorization: "Bearer " + token } }, res => {
      const code = res.statusCode;
      res.on("error", () => resolve({ code: "读取中断" }));
      if (code < 200 || code >= 300) {
        resolve({ code });
        res.destroy();
        return;
      }
      const chunks = [];
      let bytes = 0;
      res.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) {
          resolve({ code: "响应过大" });
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          resolve({ code, ...parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))) });
        } catch {
          resolve({ code: "响应无效" });
        }
      });
    });
    req.on("error", () => resolve({ code: signal.aborted ? "超时" : "连接失败" }));
  });
}

async function sample(config, at) {
  const [health, tasks] = await Promise.all([
    request(config, "/api/health", data => {
      if (data.ok !== true || typeof data.startedAt !== "string") throw Error();
      return { started: iso(Date.parse(data.startedAt)) };
    }),
    request(config, TASKS, data => ({
      failed: data.tasks.map(task => {
        if (task.status !== "failed" || typeof task.taskId !== "string" || !task.taskId) throw Error();
        return createHash("sha256").update(task.taskId).digest("hex").slice(0, 16);
      }),
    })),
  ]);
  return { at, health: health.code, tasks: tasks.code, started: health.started, failed: tasks.failed ?? [] };
}

function ok(code) {
  return typeof code === "number" && code >= 200 && code < 300;
}

// 纯汇总函数供边界测试使用。命令行无模拟时钟或缩短验收窗口的参数。
export function advance(state, entry) {
  if (state.status && state.status !== "running") return state;
  const { at, health, tasks, started, failed } = entry;
  const startMs = state.startMs ?? at;
  const gapMs = at - (state.lastMs ?? at);
  if (gapMs < 0) throw Error("系统时钟回退，保留已有记录");
  const restart = Boolean(started && state.serviceStartedAt && started !== state.serviceStartedAt);
  const errors = Number(!ok(health)) + Number(!ok(tasks));
  const failedIds = [...new Set([...(state.failedIds ?? []), ...failed])];
  const anomalies = [
    ...(gapMs > MAX_GAP ? ["间隔 " + Math.ceil(gapMs / 1000) + " 秒"] : []),
    ...(restart ? ["服务重启"] : []),
    ...(!ok(health) ? ["health " + health] : []),
    ...(!ok(tasks) ? ["tasks " + tasks] : []),
    ...(failedIds.length > (state.failedIds?.length ?? 0) ? ["首次观察到失败任务"] : []),
  ];
  const next = {
    ...state, startMs, deadlineMs: startMs + WINDOW, lastMs: at, samples: (state.samples ?? 0) + 1,
    maxGapMs: Math.max(state.maxGapMs ?? 0, gapMs), gaps: (state.gaps ?? 0) + Number(gapMs > MAX_GAP),
    requestErrors: (state.requestErrors ?? 0) + errors, restarts: (state.restarts ?? 0) + Number(restart),
    serviceStartedAt: started ?? state.serviceStartedAt, failedIds, status: "running",
    recent: [...(state.recent ?? []), ...(anomalies.length ? [iso(at) + "  " + anomalies.join("，")] : [])].slice(-8),
  };
  if (at >= next.deadlineMs) {
    next.status = next.samples >= WINDOW / MINUTE + 1 && !next.gaps && !next.requestErrors && !next.restarts && !failedIds.length
      ? "passed" : "failed";
  }
  return next;
}

function report(s) {
  const label = { running: "进行中", passed: "通过", failed: "未通过" }[s.status];
  return [
    "# Timo 72 小时耐久验收 · " + label, "",
    "采样目标 " + s.url + "。以下时间均为 UTC。",
    "开始 " + iso(s.startMs) + "，计划结束 " + iso(s.deadlineMs) + "。",
    "最近采样 " + iso(s.lastMs) + "，已观测 " + ((s.lastMs - s.startMs) / 3600000).toFixed(3) + " 小时。", "",
    "| 采样次数 | 最大间隔（秒） | 超过 90 秒 | 请求异常 | 服务重启 | 失败任务（去重） |",
    "| ---: | ---: | ---: | ---: | ---: | ---: |",
    "| " + [s.samples, (s.maxGapMs / 1000).toFixed(2), s.gaps, s.requestErrors, s.restarts, s.failedIds.length].join(" | ") + " |", "",
    "通过条件为实测满 72 小时、含起止至少 4321 次采样，且上表后四项全部为零。每分钟检查健康和最近 200 个失败主任务（含归档）。短暂异常可能落在两次采样之间。", "",
    ...(s.recent.length ? ["## 最近异常", "", ...s.recent.map(item => "- " + item), ""] : []),
    "原始采样见 samples.ndjson，检查点见 checkpoint.json。", "",
  ].join("\n");
}

function atomic(path, text) {
  const tmp = path + "." + process.pid + ".tmp";
  writeFileSync(tmp, text, { mode: 0o600, flush: true });
  renameSync(tmp, path);
}

// 每次进程启动核对追加日志。若进程在写入日志和替换检查点之间退出，重放尚未计入的样本。
function load(url, log, checkpoint) {
  let state = existsSync(checkpoint) ? JSON.parse(readFileSync(checkpoint, "utf8")) : { url, offset: 0 };
  const size = existsSync(log) ? statSync(log).size : 0;
  if (state.url !== url || !Number.isSafeInteger(state.offset) || state.offset < 0 || size < state.offset ||
      (state.offset > 0 && (!["running", "passed", "failed"].includes(state.status) ||
        !Number.isSafeInteger(state.startMs) || state.deadlineMs !== state.startMs + WINDOW ||
        !Number.isSafeInteger(state.lastMs) || state.lastMs < state.startMs ||
        (state.status !== "running" && state.lastMs < state.deadlineMs)))) {
    throw Error("检查点与目标或采样日志不匹配，请检查验收目录");
  }
  if (size > state.offset) {
    const tail = readFileSync(log).subarray(state.offset).toString("utf8");
    if (!tail.endsWith("\n")) throw Error("采样日志末行不完整，请先核查日志");
    for (const line of tail.trimEnd().split("\n")) {
      const entry = JSON.parse(line);
      if (entry.url !== url) throw Error("采样日志目标不匹配");
      state = advance(state, entry);
    }
    state.offset = size;
  }
  return state;
}

export function nextProbeAt({ startMs, lastMs, deadlineMs }) {
  const slot = Math.floor((lastMs - startMs) / MINUTE) + 1;
  return Math.min(deadlineMs, Math.max(lastMs + MINUTE / 2, startMs + slot * MINUTE));
}

async function main() {
  const mode = process.argv[2] ?? "--once";
  if (!["--watch", "--once"].includes(mode) || process.argv.length > 3) throw Error("用法：node scripts/soak-72h.mjs [--once|--watch]");
  const config = configuration(process.env);
  const { dir, url } = config;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Error("请使用真实的私有验收目录");
  const log = join(dir, "samples.ndjson");
  const checkpoint = join(dir, "checkpoint.json");
  const output = join(dir, "report.md");
  const lock = join(dir, "watch.pid");
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf8"));
    if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 0); }
      catch (err) {
        if (err.code !== "ESRCH") throw err;
        unlinkSync(lock);
      }
    } else unlinkSync(lock);
  }
  const fd = openSync(lock, "wx", 0o600);
  try {
    writeFileSync(fd, String(process.pid));
    let state = load(url, log, checkpoint);
    let notBefore = 0;
    for (;;) {
      const at = Date.now();
      if (state.status === "running" && at < state.lastMs) throw Error("系统时钟回退，保留已有记录");
      // A timer can wake just before a minute boundary. Recheck the same target
      // before probing or writing, without changing first-run or resume behavior.
      if (at < notBefore) {
        await sleep(notBefore - at);
        continue;
      }
      if ((!state.status || state.status === "running") && (!state.lastMs || at >= state.deadlineMs || at - state.lastMs >= 30_000)) {
        const probe = await sample(config, at);
        const entry = {
          url, ...probe, gapMs: at - (state.lastMs ?? at),
          restart: Boolean(probe.started && state.serviceStartedAt && probe.started !== state.serviceStartedAt),
        };
        const line = JSON.stringify(entry) + "\n";
        state = advance(state, entry);
        appendFileSync(log, line, { mode: 0o600, flush: true });
        state.offset += Buffer.byteLength(line);
      }
      atomic(checkpoint, JSON.stringify(state, null, 2) + "\n");
      atomic(output, report(state));
      if (mode === "--once" || state.status !== "running") return;
      notBefore = nextProbeAt(state);
    }
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error("验收采样中断", error.code ?? (error instanceof SyntaxError ? "检查点或日志无效" : error.message));
    process.exitCode = 1;
  });
}
