<p align="center">
  <img src="docs/assets/timo-logo.svg" alt="Timo Logo" width="64" height="64" />
</p>

<h1 align="center">Timo</h1>

<p align="center">
  <a href="https://github.com/chiga0/timo/actions/workflows/ci.yml"><img src="https://github.com/chiga0/timo/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24-18181b?style=flat" alt="Node >= 24" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-18181b?style=flat" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="README.md">中文</a> · <strong>English</strong>
</p>

> **Timo — A local personal assistant that follows through on delegated work**

If you already use Codex, Qwen Code, Pi, or OpenCode across multiple terminal tabs, it is easy to lose track of which agent is doing what—or which working branch just got dirtied.

Development and operations are the first supported scenarios. Available capabilities depend on your configured runtimes, workspaces, knowledge, Skills, connections and permissions. Local runtimes still run as your OS user: worktrees and the managed gateway do not provide a host sandbox. Use trusted repositories and verification commands. Cloud workers are not yet integrated; scheduled follow-ups require the local service to be running.

Timo gives you one clean local workbench for all of them. Chat normally in one place, and when you delegate real work, Timo spins up an isolated `git worktree`, runs your installed CLI agent in the background, verifies the result in a clean checkout, and reports back—interrupting you only when a dangerous action or real blocker needs your call.

> *"Timo, investigate the timeout retry bug in `order-api`, fix it with unit tests, and tell me once independent verification passes. Do not deploy to production."*

<p align="center">
  <img src="docs/assets/workbench-light.png" alt="Timo Web Workbench (Light)" width="100%" />
</p>

<details>
<summary>Dark Theme Preview</summary>
<p align="center">
  <img src="docs/assets/workbench-dark.png" alt="Timo Web Workbench (Dark)" width="100%" />
</p>
</details>

---

## Why Timo

- **One chat entry, isolated background work**: Quick questions and read-only lookups stay in chat without creating noise tasks. Code changes run in isolated `git worktree` checkouts and render as a single live-updating task card in your thread.
- **Reuses your installed CLI agents**: No custom agent loop and no vendor lock-in. Timo probes `qwen-code`, `codex`, `pi`, `opencode` (and optional `t3`) on your `PATH`, and lets you hand off uncommitted work from one agent to another mid-task.
- **Quiet by default, strict at red lines**: Verbose tool logs stay inside the task detail page, and completed tasks never nag your inbox. Git/API tokens stay in Timo's local gateway (never exposed to agent subprocesses), dangerous commands or production targets pause for your approval, and every delivery is verified independently.
- **Remembers context and watches schedules**: Keeps lightweight cross-session instructions and notes, supports one-off follow-up timers, 5-field Cron schedules, and webhooks—staying silent when nothing needs attention and respecting quiet hours.

---

## Architecture at a Glance

```mermaid
flowchart TB
    User["You (Web UI / CLI)"] --> Timo
    Trigger["Timers / Webhooks"] --> Timo

    subgraph Timo["Timo Local Daemon"]
        Control["Chat · Task Scheduler · Memory · Timers"]
        Guard["Permission Gate · Verifier · Outbox Pacing"]
    end

    Timo -->|"Isolated git worktree"| Agents["Installed CLI Agents\n(Codex / Qwen Code / Pi / OpenCode)"]
    Agents -->|"Controlled local MCP only"| Guard
    Guard -->|"Isolated credential injection"| Ext["Git / PR / CI / Logs"]
```

> For design trade-offs and flow diagrams, see [Architecture & Runtime](docs/architecture.md).

---

## Supported Executors

Timo automatically probes `PATH` on startup. Install and sign in to any one or more of the following CLIs:

| Executor ID | CLI Binary | Streaming | Live Steer | Native Resume | Local MCP Gateway |
| --- | --- | :---: | :---: | :---: | :---: |
| `qwen-code` | `qwen` / `qwen-code` | ✅ | ✅ | ✅ | ✅ |
| `pi` | `pi` | ✅ | — | — | Env injection |
| `codex` | `codex` | ✅ | — | ✅ | ✅ |
| `opencode` | `opencode` | ✅ | — | ✅ | Env injection |
| `t3` (optional) | T3 Code MCP | ✅ | — | ✅ | MCP |

---

## Quick Start

### Prerequisites

- **Node.js >= 24** (uses built-in `node:sqlite`, zero native C++ build steps)
- **Git** (for isolated `git worktree` management)
- At least one authenticated local CLI (`qwen`, `codex`, `pi`, or `opencode`)

### 1. Install & Build

```sh
git clone https://github.com/chiga0/timo.git
cd timo
npm ci
npm run build
```

### 2. Start the Local Daemon & Web Workbench

```sh
# Binds to 127.0.0.1 only; generates a random 256-bit token if TIMO_SESSION_TOKEN is unset
npm start
```

Open the URL printed in your terminal:

```text
web http://127.0.0.1:8790/?token=<session-token>
```

Open **Settings** in the bottom-left to register local Git/doc folders, edit persistent instructions, or add timers. Press `Ctrl+C` for graceful shutdown.

### 3. CLI Usage

Once `timo serve` is running, CLI commands talk over `~/.timo/timo.sock` (`0600`):

```sh
# Check probed executors
node dist/src/cli.js executors

# Delegate a repository delivery task
node dist/src/cli.js create \
  --request-id req-001 \
  --repo /path/to/your-repo:main \
  --request "Fix timeout retry logic and add unit tests" \
  --executor qwen-code \
  --check "npm test"

# Inspect, steer, hand off, stop, or view efficiency metrics
node dist/src/cli.js list
node dist/src/cli.js get <TASK_ID>
node dist/src/cli.js steer <TASK_ID> --message "Keep changes scoped to src/retry.ts"
node dist/src/cli.js handoff <TASK_ID> --executor pi --reason "Switch executor"
node dist/src/cli.js stop <TASK_ID>
node dist/src/cli.js metrics

# Manage timers, layered memory (Dreaming), and message outbox
node dist/src/cli.js timers list
node dist/src/cli.js timers add --kind schedule --name "Daily CI Digest" --cron "0 9 * * 1-5" --prompt "Summarize failed CI"
node dist/src/cli.js memory list
node dist/src/cli.js memory dream
node dist/src/cli.js outbox list
```

---

## Environment Variables

See [.env.example](.env.example) for a complete template (all optional):

| Variable | Default | Description |
| --- | --- | --- |
| `TIMO_HOME` | `~/.timo` | Local data directory (SQLite DB, settings, memory, worktrees, run logs) |
| `TIMO_HTTP_PORT` | `8790` | Web Workbench & API port on `127.0.0.1`; override the port or set `0` to disable Web and use only the Unix Socket |
| `TIMO_SESSION_TOKEN` | random 256-bit | Optional fixed loopback token for local development |
| `TIMO_RUN_DEADLINE_MS` | `120000` | Per-run hard wall-clock deadline in ms (e.g. `600000` for large repos) |
| `TIMO_MCP_PORT` | random free port | Loopback port for the local Capability MCP Gateway |

---

## Development & Verification

```sh
npm run typecheck
npm run build
npm test
```

## Documentation

- **Product & Roadmap**: [Product PRD & Minimal Prototype](docs/product.html) · [Milestones](docs/milestones.md)
- **Architecture & Code**: [Architecture & Runtime](docs/architecture.md) · [Technical Design](docs/technical-design.md) · [Domain Model](docs/domain-model.md)
- **Verification & Contributing**: [Acceptance Scenarios](docs/acceptance.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · [CHANGELOG.md](CHANGELOG.md)

## License

Released under the [MIT License](LICENSE).
