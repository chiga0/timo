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

> **Timo — 持续跟进交办事项的本地个人助理**

Timo 在一个主对话里回答问题、接收交办、跟进进展，并在需要你做决定时提醒你。当前优先服务研发与运维，可用能力由执行器、工作区、知识资料、Skills、连接与授权共同决定。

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
- **默认安静，必要时找你**：过程日志收在任务详情，完成后在原任务卡汇报；执行异常会先有限重试、纠偏或换代理。受管工具的红线操作需要批准，自动恢复耗尽后才请求排障。
- **会记事，也能定时跟进**：保存你的偏好，按每天、工作日、每周或指定延迟自动跟进。可设免打扰时段；服务关闭或电脑休眠期间不会执行。

当前适用范围是单用户、可信仓库上的本地工作。网关约束经过它的调用，worktree 隔离工作目录；本机 CLI 仍以当前用户身份运行，权限取决于各 Runtime，不能据此视作宿主沙箱。独立验收使用最小环境和临时 HOME，仍应只执行可信项目的检查命令。云端 Worker 尚未接入，详见 [执行环境边界](docs/technical-design.md#5-恢复合同与执行环境边界)。

---

## 从主对话开始

打开工作台就能接着上次的对话聊。升级时，Timo 会固定最近有消息的会话，其他旧记录保留在本地。点「清屏」可以暂时隐藏历史，点「恢复显示」找回。清屏保留上下文、当前草稿、附件和后台任务。想查进度或处理审批，随时从左侧「任务」或「待我处理」进入。

直接说目标、限制和希望收到的结果。Timo 根据意图和可用能力判断是否需要后台处理。普通问答留在主对话，后台工作只显示一张持续更新的任务卡。输入 `/` 只用于选择已启用的技能。

| 你可以这样说 | Timo 如何处理 |
| --- | --- |
| 这个项目最近改了什么？ | 只读查询后直接回答。 |
| 请调研三种迁移方案，整理成本和风险，完成后告诉我。 | 交给后台做只读分析，结果回到原卡。 |
| 请让两位评审分别提案、互相质疑，最后给我一个建议。 | 可安排两份提案、双向审查、修订和裁决。可在「助理与代理」指定会审小队。 |
| 修好订单项目的超时问题，补上测试并验收。 | 核实已登记的 Git 工作区及权限，在隔离目录中开发和验收。 |
| 沿用上次迁移评估的结论，再核对回滚成本。 | 引用已完成任务的结论。若有多个可能的目标，先澄清。 |
| 20 分钟后提醒我带好证件。 | 到时发文字提醒，触发时不调用模型。 |
| 每周五下午四点核对本周进展，列出仍需我拍板的事项。 | 到时由助理按可用资料和授权处理。缺少数据源时说明限制。 |

也可以在「设置 → 偏好与自动跟进」选择文字提醒或定时交办。计划按运行服务的电脑时区执行，受后台唤醒开关和免打扰时段约束。关机或休眠期间无法准点执行，恢复后按所选策略补发或跳过。旧版专属计划升级后自动暂停，原内容仍可查看，请确认内容后按需重新安排。

在「设置 → 技能 Skills」里搜索并试用可信技能。试用只填入草稿，补充目标并发送后才开始处理。

仓库提供两份可选的只读示例。将本地 `examples/skills` 目录导入技能库后，可用 [daily-focus](examples/skills/daily-focus/SKILL.md) 整理今日优先事项，或用 [delivery-check](examples/skills/delivery-check/SKILL.md) 核对材料能否证明交付完成。两者均只依据用户提供的内容，不会自动安装。

更多说明见 [产品设计](docs/product.html)、[产品与源码对照](docs/assistant-comparison.md) 和 [历史实机记录](docs/assistant-dogfood.md)。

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
    Agents -->|"受管平台调用"| Guard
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
npm start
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
node dist/src/cli.js timers add --action reminder --kind followup --delay-min 30 --name "提醒" --prompt "去取快递"
node dist/src/cli.js timers add --action assistant --kind schedule --name "每日 CI 晨报" --cron "0 9 * * 1-5" --prompt "汇总昨日失败 CI"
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
| `TIMO_HTTP_PORT` | `8790` | Web 工作台与 API 仅监听 `127.0.0.1`；可覆盖端口，设为 `0` 关闭 Web，仅保留 Unix Socket |
| `TIMO_SESSION_TOKEN` | 启动随机生成 | 自定义本地回环 Session Token（仅限本机开发） |
| `TIMO_RUN_DEADLINE_MS` | `0` | 不人为中断正常长任务；可设置单次硬超时（毫秒）。默认由 Watchdog 和用户停止操作监督 |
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
