// macOS only. See docs/soak-72h.md. The launch agent supervises processes, never agent decisions.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const source = dirname(dirname(fileURLToPath(import.meta.url)));
const label = "io.timo.soak-18872";
const port = 18872;
const url = "http://127.0.0.1:" + port;
const interval = 30 * 60_000;
const read = file => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
function save(file, data) {
  writeFileSync(file + ".tmp", JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flush: true });
  renameSync(file + ".tmp", file);
}
const xml = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function paths(root) {
  const release = join(root, "release");
  const home = join(root, "home");
  const results = join(root, "results");
  return { root, home, release, results, node: join(release, "bin/node"),
    checkpoint: join(results, "checkpoint.json"), state: join(results, "supervisor.json"),
    manifest: join(root, "versions.json"), token: join(root, "session-token"), plist: join(root, label + ".plist") };
}

function plist(p) {
  const args = [p.node, join(p.release, "scripts/soak-launchd.mjs"), "supervise", p.root];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${args.map(a => "<string>" + xml(a) + "</string>").join("")}</array>
  <key>WorkingDirectory</key><string>${xml(p.release)}</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${xml(dirname(p.node) + ":" + process.env.PATH)}</string>
    <key>HOME</key><string>${xml(process.env.HOME)}</string>
  </dict>
  <key>StandardErrorPath</key><string>${xml(join(p.results, "launchd.err"))}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>ExitTimeOut</key><integer>30</integer>
</dict></plist>\n`;
}

function prepare(p) {
  if (Buffer.byteLength(join(p.home, "timo.sock")) > 102) throw Error("路径过长，请缩短验收目录");
  if (p.root === source || p.root.startsWith(source + "/")) throw Error("验收目录必须在仓库外");
  if (existsSync(p.root)) throw Error("请指定未使用的新目录，已有验收请用 resume");
  for (const file of ["dist/src/cli.js", "dist/web/index.html", "scripts/soak-workload.mjs", "node_modules/.package-lock.json"]) {
    if (!existsSync(join(source, file))) throw Error("缺少 " + file + "，请先构建完整快照");
  }
  mkdirSync(p.root, { mode: 0o700 });
  for (const path of [p.results, p.home, dirname(p.node), join(p.release, "scripts")]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  copyFileSync(process.execPath, p.node);
  // Synthetic numeric probes only need the scoped Timo MCP server.
  writeFileSync(join(p.release, "bin/qwen-guard"), '#!/bin/sh\nexec qwen --allowed-mcp-server-names timo --exclude-tools run_shell_command write_file edit exit_plan_mode notebook_edit agent create_sub_session cron_create cron_delete cron_list enter_worktree exit_worktree record_artifact send_message task_stop todo_write update_goal loop_wakeup skill web_fetch web_search read_file read_many_files list_directory glob grep_search computer_use__start_session "$@"\n', { flag: "wx", mode: 0o700 });
  const hashes = {};
  for (const item of ["package.json", "package-lock.json", "dist/src", "dist/web", "node_modules",
    "scripts/soak-launchd.mjs", "scripts/soak-72h.mjs", "scripts/soak-workload.mjs"]) {
    const dest = join(p.release, item);
    cpSync(join(source, item), dest, { recursive: true, verbatimSymlinks: true });
    if (lstatSync(dest).isFile()) hashes[item] = createHash("sha256").update(readFileSync(dest)).digest("hex");
  }
  const git = (...args) => execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim();
  save(p.manifest, { capturedAt: new Date().toISOString(), commit: git("rev-parse", "HEAD"),
    dirty: Boolean(git("status", "--porcelain")), node: execFileSync(p.node, ["--version"], { encoding: "utf8" }).trim(),
    url, hashes });
  writeFileSync(p.token, randomBytes(32).toString("hex") + "\n", { flag: "wx", mode: 0o600 });
  writeFileSync(p.plist, plist(p), { flag: "wx", mode: 0o600 });
  execFileSync("/usr/bin/plutil", ["-lint", p.plist]);
}

async function checkPort() {
  await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", () => reject(Error("18872 已占用，未启动、未连接其他服务")));
    server.listen(port, "127.0.0.1", () => server.close(resolvePort));
  });
}

function install(p, action) {
  const domain = "gui/" + process.getuid();
  const active = join(process.env.HOME, "Library/LaunchAgents", label + ".plist");
  const run = (args) => spawnSync("/bin/launchctl", args, { encoding: "utf8" });
  const info = run(["print", domain + "/" + label]);
  const expected = readFileSync(p.plist, "utf8");
  if (existsSync(active) && readFileSync(active, "utf8") !== expected) throw Error("已有其他验收使用该标签");
  if (info.status === 0) {
    if (!info.stdout.includes(p.node) || !existsSync(active)) throw Error("拒绝接管其他守护进程");
    if (action !== "stop") throw Error("已加载，请先检查 status");
    execFileSync("/bin/launchctl", ["bootout", domain + "/" + label]);
  }
  if (action === "stop") {
    if (existsSync(active)) unlinkSync(active);
    return;
  }
  if (read(p.state)?.finishedAt) throw Error("验收已结束，请使用新的目录");
  mkdirSync(dirname(active), { recursive: true });
  if (!existsSync(active)) writeFileSync(active, expected, { flag: "wx", mode: 0o600 });
  execFileSync("/bin/launchctl", ["bootstrap", domain, active]);
}

export function nextWorkload(checkpoint, state, now) {
  if (!checkpoint?.samples || state.finishedAt) return;
  if (checkpoint.status === "passed" || checkpoint.status === "failed") {
    if (now >= checkpoint.deadlineMs) return "final";
    return;
  }
  if (!checkpoint.serviceStartedAt || now >= checkpoint.deadlineMs) return;
  const slot = Math.floor((now - checkpoint.startMs) / interval);
  if (slot >= 0 && slot > (state.lastSlot ?? -1)) return slot;
}

async function supervise(p) {
  const state = read(p.state) ?? { serviceExits: 0, monitorExits: 0, workloadFailures: 0 };
  if (state.finishedAt) return;
  const token = readFileSync(p.token, "utf8").trim();
  const { PATH, HOME, USER, LANG, TMPDIR } = process.env;
  const common = { PATH, HOME, USER, LANG, TMPDIR, TIMO_HOME: p.home };
  const probe = { ...common, TIMO_SOAK_DIR: p.results, TIMO_SOAK_URL: url, TIMO_SOAK_TOKEN: token };
  function record(event, extra = {}) {
    appendFileSync(join(p.results, "supervisor.ndjson"), JSON.stringify({ at: new Date().toISOString(), event, ...extra }) + "\n", { mode: 0o600 });
    save(p.state, state);
  }
  function launch(role, args, env) {
    // The service already keeps its own private log. Its stderr includes a token, never duplicate it.
    const child = spawn(p.node, args, { cwd: p.release, env, stdio: "ignore" });
    child.once("error", err => record(role + "_error", { code: err.code }));
    record(role + "_start", { pid: child.pid });
    return child;
  }
  const alive = child => child?.pid && child.exitCode === null && child.signalCode === null;
  async function stop(child) {
    if (!alive(child)) return;
    child.kill("SIGTERM");
    for (let i = 0; i < 120 && alive(child); i++) await delay(100);
    if (alive(child)) child.kill("SIGKILL");
  }
  async function ready() {
    try {
      const res = await fetch(url + "/api/health", { redirect: "error", signal: AbortSignal.timeout(2000),
        headers: { Authorization: "Bearer " + token } });
      if (!res.ok) return false;
      const body = await res.json();
      return body.ok === true && body.defaultRepoPath === p.release;
    } catch { return false; }
  }
  let closing = false;
  process.on("SIGTERM", () => { closing = true; });
  process.on("SIGINT", () => { closing = true; });
  let service, monitor, work, slot, workStarted, readyAt, serviceStarted, monitorStarted;
  let restartAfter = 0, nextProbe = 0, unhealthy = 0;
  const boot = Date.now();
  state.starts = (state.starts ?? 0) + 1;
  record("supervisor_start", { pid: process.pid });
  try {
    while (!closing) {
      const now = Date.now();
      const checkpoint = read(p.checkpoint);
      const terminal = checkpoint && checkpoint.status !== "running";
      // Never restart a service with recurring timers after its acceptance window.
      if (checkpoint && now >= checkpoint.deadlineMs &&
          (!alive(service) || now - checkpoint.deadlineMs > 180_000)) {
        state.finishedAt = new Date().toISOString();
        state.aborted = "window_expired";
        record("window_expired");
        break;
      }
      if (!checkpoint && now - boot > 300_000) {
        state.finishedAt = new Date().toISOString();
        state.aborted = "monitor_unavailable";
        record("monitor_unavailable");
        break;
      }
      if (service && !alive(service)) {
        state.serviceExits++;
        record("service_exit", { code: service.exitCode, signal: service.signalCode });
        service = readyAt = undefined;
        restartAfter = now + 10_000;
      }
      if (!service && now >= restartAfter) {
        await checkPort();
        service = launch("service", ["dist/src/cli.js", "serve"], {
          ...common, TIMO_QWEN_COMMAND: join(p.release, "bin/qwen-guard"), TIMO_HTTP_PORT: String(port), TIMO_SESSION_TOKEN: token,
        });
        serviceStarted = now;
        unhealthy = 0;
      }
      if (alive(service) && (!readyAt || now >= nextProbe)) {
        nextProbe = now + 60_000;
        if (await ready()) {
          if (!readyAt) record("service_ready");
          readyAt = now;
          unhealthy = 0;
        } else if (readyAt && ++unhealthy >= 3) {
          record("service_unresponsive");
          await stop(service);
          readyAt = undefined;
          continue;
        }
      }
      if (service && !readyAt && now - serviceStarted > 90_000) {
        record("service_start_timeout");
        await stop(service);
      }
      if (alive(monitor) && !terminal && now - Math.max(monitorStarted, checkpoint?.lastMs ?? 0) > 150_000) {
        record("monitor_stale");
        await stop(monitor);
      }
      if (monitor && !alive(monitor)) {
        if (!terminal) {
          state.monitorExits++;
          record("monitor_exit", { code: monitor.exitCode, signal: monitor.signalCode });
        }
        monitor = undefined;
      }
      if (!terminal && !monitor && (readyAt || checkpoint)) {
        monitorStarted = now;
        monitor = launch("monitor", ["scripts/soak-72h.mjs", "--watch"], probe);
      }
      if (work && now - workStarted > 180_000 && alive(work)) {
        record("workload_timeout", { slot });
        await stop(work);
      }
      if (work && !alive(work)) {
        if (work.exitCode !== 0) state.workloadFailures++;
        if (slot !== "final") state.lastSlot = slot;
        record("workload_exit", { slot, code: work.exitCode, signal: work.signalCode });
        if (slot === "final") {
          state.finalExitCode = work.exitCode ?? 1;
          state.finishedAt = new Date().toISOString();
          break;
        }
        work = undefined;
      }
      const due = nextWorkload(checkpoint, state, now);
      if (!closing && !work && due !== undefined && ((readyAt && !unhealthy) || (due === "final" && now - checkpoint.deadlineMs >= 90_000))) {
        slot = due;
        if (slot !== "final" && slot > (state.lastSlot ?? -1) + 1) {
          state.skipped = (state.skipped ?? 0) + slot - (state.lastSlot ?? -1) - 1;
        }
        workStarted = now;
        work = launch("workload", ["scripts/soak-workload.mjs"], slot === "final" ? { ...probe, TIMO_SOAK_FINAL: "1" } : probe);
        record("workload_slot", { slot });
      }
      await delay(2000);
    }
  } finally {
    await Promise.all([stop(work), stop(monitor), stop(service)]);
    record("supervisor_stop", { finished: Boolean(state.finishedAt) });
  }
}

async function main() {
  process.umask(0o077);
  const [action, input] = process.argv.slice(2);
  if (process.platform !== "darwin" || process.versions.node.split(".")[0] !== "24") throw Error("需要 macOS 和 Node 24");
  if (!input || !isAbsolute(input) || !["install", "prepare", "status", "stop", "resume", "supervise"].includes(action)) {
    throw Error("用法：node scripts/soak-launchd.mjs install|prepare|status|stop|resume /绝对验收目录");
  }
  const path = resolve(input);
  if (action === "prepare" || action === "install") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const p = paths(join(realpathSync(dirname(path)), basename(path)));
  if (action === "status") {
    console.log(JSON.stringify({ root: p.root, supervisor: read(p.state), checkpoint: read(p.checkpoint) }, null, 2));
    return;
  }
  if (action === "install" || action === "resume") await checkPort();
  if (action === "prepare" || action === "install") prepare(p);
  if (realpathSync(p.root) !== p.root) throw Error("请使用规范真实路径，勿使用软链接");
  if (action === "supervise") {
    if (source !== p.release || process.execPath !== p.node) throw Error("只能通过快照内的节点和脚本监控");
    return supervise(p);
  }
  if (action !== "prepare") {
    install(p, action);
  }
  console.log(action, p.root);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(err => { console.error(err.code ?? err.message); process.exitCode = 1; });
}
