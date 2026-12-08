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
  <strong>中文</strong> · <a href="README_EN.md">English</a>
</p>

> **Timo — 跑在你自己电脑上的本地任务管家**

你本机可能已经装了 Codex、Qwen Code、Pi 或 OpenCode，但同时开几个终端让它们改不同仓库时，很快就会忘了谁跑到哪一步、谁把当前分支改乱了。

Timo 把这些 CLI Agent 统一起来：你在一个网页对话窗口里交代事情，Timo 负责开好隔离的 `git worktree`、在后台调度你本机已有的 Agent 干活、在干净目录独立跑完测试再向你汇报；只有真正危险或卡住的事情，才会跳出来等你拍板。

> “Timo，帮我查一下 `order-api` 的超时重试问题，顺便补齐单测，等验证通过再告诉我。这次不要发布。”

<p align="center">
  <img src="docs/assets/workbench-light.png" alt="Timo 极简黑白 Web 工作台（浅色模式）" width="100%" />
</p>

<details>
<summary>深色模式预览（Dark Theme）</summary>
<p align="center">
  <img src="docs/assets/workbench-dark.png" alt="Timo 极简黑白 Web 工作台（深色模式）" width="100%" />
</p>
</details>

---

## Timo 帮你解决什么问题

- **一个对话入口，干活在后台**：日常问答和查代码直接在对话里回答，不建多余任务；真正要改代码或做长耗时分析时，Timo 自动开独立 `git worktree` 跑在后台，主对话里只留一张实时更新的任务卡。
- **直接用你本机已装的 Agent**：不重造轮子、不绑定厂商，自动探测本机的 `qwen-code`、`codex`、`pi`、`opencode`（以及可选的 `t3`）。任务中途卡住了，还能一键把未提交改动迁移到另一个 Agent 接着跑。
- **默认安静，红线才找你**：过程日志全部收在任务详情页，干完活静默汇报，绝不把「待我处理」塞满；你的 Git/API 凭据留在 Timo 本地网关里，Agent 进程拿不到真实 Token；遇到生产发布、危险命令或卡死时会自动拦下等你确认。
- **会记事，也能定时盯着**：跨会话记住你的编码习惯和项目规则，支持设一次性跟进提醒、Cron 定时巡检和外部 Webhook 通知；没事就安静不打扰，夜间还能设免打扰时段。

---

## 一眼看懂整体架构

```mermaid
flowchart TB
    User["你（Web 工作台 / CLI）"] --> Timo
    Trigger["定时提醒 / 外部 Webhook"] --> Timo

    subgraph Timo["Timo 本机守护进程"]
        Control["对话 · 任务调度 · 记忆 · 定时"]
        Guard["权限闸门 · 独立验收 · 消息节流"]
    end

    Timo -->|"独立 git worktree 隔离目录"| Agents["你本机已装的 CLI Agent\n（Codex / Qwen Code / Pi / OpenCode）"]
    Agents -->|"仅通过本地受控网关访问"| Guard
    Guard -->|"本机凭据隔离注入"| Ext["Git / PR / CI / 日志"]
```

> 想了解工作流程与安全边界细节，可以看 [架构与运行机制](docs/architecture.md)。

---

## 支持的执行器

Timo 启动时自动探测 `PATH` 中可用的原生 CLI，只需安装并登录你常用的任意一个或多个：

| 执行器 ID | 对应 CLI | 流式输出 | 运行中纠偏 | 原生续接 | 本地 MCP 网关 |
| --- | --- | :---: | :---: | :---: | :---: |
| `qwen-code` | `qwen` / `qwen-code` | ✅ | ✅ | ✅ | ✅ |
| `pi` | `pi` | ✅ | — | — | 环境变量注入 |
| `codex` | `codex` | ✅ | — | ✅ | ✅ |
| `opencode` | `opencode` | ✅ | — | ✅ | 环境变量注入 |
| `t3`（可选） | T3 Code MCP | ✅ | — | ✅ | MCP |

---

## 快速开始

### 环境要求

- **Node.js >= 24**（使用内置 `node:sqlite`，无需额外原生编译）
- **Git**（用于隔离 `git worktree`）
- 至少安装并登录上述任意一个本机 CLI（如 `qwen`、`codex`、`pi` 或 `opencode`）

### 1. 安装与构建

```sh
git clone https://github.com/chiga0/timo.git
cd timo
npm ci
npm run build
```

### 2. 启动本机服务与 Web 工作台

```sh
# 仅监听 127.0.0.1；未设置 TIMO_SESSION_TOKEN 时启动自动生成随机令牌
TIMO_HTTP_PORT=8790 npm start
```

终端会打印带一次性令牌的本机访问地址：

```text
web http://127.0.0.1:8790/?token=<session-token>
```

在浏览器打开即可使用。按需在左下角 **设置** 中添加 Git 仓库/文档目录、配置习惯记忆或定时巡检。按 `Ctrl+C` 可优雅停止。

### 3. 常用 CLI 命令

服务启动后，CLI 通过 `~/.timo/timo.sock`（`0600`）与本地服务通信：

```sh
# 查看本机可用的执行器
node dist/src/cli.js executors

# 交办一个代码交付任务（自动隔离 worktree + 独立跑验收命令）
node dist/src/cli.js create \
  --request-id req-001 \
  --repo /path/to/your-repo:main \
  --request "修复超时重试逻辑并补充单元测试" \
  --executor qwen-code \
  --check "npm test"

# 查看、纠偏、换引擎接力、停止或看效率统计
node dist/src/cli.js list
node dist/src/cli.js get <TASK_ID>
node dist/src/cli.js steer <TASK_ID> --message "请只修改 src/retry.ts"
node dist/src/cli.js handoff <TASK_ID> --executor pi --reason "切换执行器继续"
node dist/src/cli.js stop <TASK_ID>
node dist/src/cli.js metrics

# 管理定时器、持久记忆（Dreaming）与消息 Outbox
node dist/src/cli.js timers list
node dist/src/cli.js timers add --kind schedule --name "每日 CI 晨报" --cron "0 9 * * 1-5" --prompt "汇总昨日失败 CI"
node dist/src/cli.js memory list
node dist/src/cli.js memory dream
node dist/src/cli.js outbox list
```

---

## 环境变量

完整模板见 [.env.example](.env.example)（全部可选）：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `TIMO_HOME` | `~/.timo` | 数据根目录（SQLite 数据库、配置、记忆、worktree 与运行日志） |
| `TIMO_HTTP_PORT` | 未开启 | 设置端口号（如 `8790`）即在 `127.0.0.1` 开启 Web 工作台与 API |
| `TIMO_SESSION_TOKEN` | 启动随机生成 | 自定义本地回环 Session Token（仅限本机开发） |
| `TIMO_RUN_DEADLINE_MS` | `120000` | 单次执行器运行超时（毫秒），大仓库可调大至 `600000` |
| `TIMO_MCP_PORT` | 随机可用端口 | 本地 Capability MCP 网关监听端口（仅绑定 `127.0.0.1`） |

---

## 开发与测试

```sh
npm run typecheck
npm run build
npm test
```

## 文档导航

- **了解产品与交互**：[产品设计与极简原型](docs/product.html) · [实施里程碑](docs/milestones.md)
- **看懂架构与设计**：[架构与运行机制](docs/architecture.md) · [技术设计与代码结构](docs/technical-design.md) · [领域模型与状态机](docs/domain-model.md)
- **验收与贡献**：[首版验收剧本](docs/acceptance.md) · [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md) · [CHANGELOG](CHANGELOG.md)

## 开源协议

基于 [MIT 许可证](LICENSE) 开源。
