# Timo 技术设计与代码结构

本文面向需要阅读源码、排查问题或参与开发的贡献者，说明技术选型、模块目录结构、关键异步时序与安全工程契约。

---

## 1. 技术选型

遵循 **“单进程轻底座、零额外重依赖、事件驱动 + SQLite 账本、极简黑白 Web”** 原则：

| 层 | 采用方案 | 说明 |
| --- | --- | --- |
| **运行时与语言** | Node.js >= 24、TypeScript 严格模式、ESM | 直接使用 Node 24 内置 `node:sqlite` 与 `node:test`，零原生 C++ 编译依赖。 |
| **持久化存储** | SQLite（WAL + 外键 + `BEGIN IMMEDIATE`）+ 本地 `0600` 文件 | 单进程控制面独占写入，网络 I/O 期间绝不持有数据库事务；大体积输入与运行流日志放 `~/.timo/blobs/` 与 `~/.timo/runs/`。 |
| **控制面接口** | 原生 `node:http`（Unix Socket + Loopback HTTP/SSE） | CLI 走 `~/.timo/timo.sock`（`0600`）；Web 走 `127.0.0.1:<port>`（带 256-bit Session Token）；支持 SSE 增量断线重连与 Fast-Ack Webhook。 |
| **执行器接入** | 统一 `ExecutionAdapter` + 归一化 `RunStreamEvent` | 薄适配器直连本机 CLI（`qwen-code`、`codex`、`pi`、`opencode`）及可选 `t3`（`@modelcontextprotocol/sdk`）。 |
| **Web 工作台** | React 19 + Vite + Zinc 极简黑白样式 | 构建产物（`dist/web/`）由 `timo serve` 内嵌托管，零额外前端部署步骤。 |

---

## 2. 代码结构

```text
timo/
├── src/
│   ├── adapters/        # 原生 CLI 适配器（pi / qwen-code / codex / opencode / t3）与 Provider 探测
│   ├── always-on/       # 持续在线原语：EventInbox、Timers/Cron、ProactiveRunner、MessageOutbox、Evals
│   ├── auth/            # StandingPolicy 分级授权、Inbox 防火墙、Proposals、DeferredCalls、RiskClassifier
│   ├── capabilities/    # 运行时能力清单聚合与派发前预检
│   ├── events/          # 追加式 task_events 账本、TypedEventBus、outbox_jobs 与单事务 TransitionWriter
│   ├── gateway/         # 本地 Capability MCP Gateway（工具裁剪、Fencing Token、凭据隔离、Chief 工具）
│   ├── http/            # node:http 路由、REST/SSE 控制面、Fast-Ack Webhook 与静态 Web 托管
│   ├── knowledge/       # 知识库索引/上下文装配与敏感信息脱敏
│   ├── memory/          # 分层持久记忆（~/.timo/memory/）与 MemoryDreamer 策展
│   ├── metrics/         # S07 交付效率度量统计
│   ├── platform/        # GitHub (gh) 与企业 Git/GitLab 平台适配器
│   ├── service/         # TaskService、TaskRunner、MainChatRunner、Handoff 与 serve 守护进程入口
│   ├── skills/          # 跨执行器统一 Skill 注册表与导入/再同步
│   ├── store/           # SQLite 迁移、TaskStore、ChatStore、ArtifactStore 与 AttachmentStore
│   ├── verify/          # 声明式独立验收管线（command_check / platform_mr / log_citation / human_signoff）
│   ├── watchdog/        # 一级 0-Token 活性/循环/漂移检测与二级总助理会诊
│   └── workspace/       # 平铺分支复用（branches/<repo>/<branch-slug> + 租约锁）、并发隔离兜底、不可变交接（g1 -> g2）与 RunStreamStore
├── web/                 # React 19 + Vite Web 工作台源码
├── test/                # node:test 自动化测试套件（覆盖工程契约与产品不变量）
└── docs/                # 架构、领域模型、PRD 原型 HTML、里程碑与验收剧本
```

---

## 3. 关键运行时序

### 3.1 代码交付与独立验收

```mermaid
sequenceDiagram
    actor User as 用户
    participant API as 控制面 (HTTP / Ledger / Bus)
    participant WS as Workspace + MCP Gateway
    participant Agent as 本机 CLI Agent
    participant Verify as 独立验收器

    User->>API: 交办任务（带 requestId 去重）
    API->>WS: 准备独立 worktree + 签发代次 Fencing Token
    API->>Agent: 启动执行（仅暴露当前授权工具）
    Agent->>WS: 调用受控工具（经 RiskClassifier 校验与凭据隔离）
    opt Watchdog 发现卡死 / 死循环
        API->>Agent: 注入纠偏（Steer）或冻结 Diff 切换 g2 执行器
    end
    Agent-->>API: 提交候选 headSha
    API->>Verify: 在干净检出目录独立跑单测 / 查 CI
    Verify-->>API: 全部通过 -> 写入完成结论
    API-->>User: 主对话任务卡原地更新结论
```

### 3.2 定时 / Webhook 唤醒与 Outbox 节流

```mermaid
sequenceDiagram
    participant Trigger as TimerScheduler / Webhook
    participant Inbox as EventInboxStore
    participant Proactive as ProactiveEventRunner
    participant Agent as 本机 CLI Agent
    participant Outbox as MessageOutbox
    participant Chat as 主对话

    Trigger->>Inbox: 0-Token 到期写入 或 Fast-Ack 202 落盘去重
    Inbox->>Proactive: 按 inboxKey 单 Worker 批量认领（带租约续期）
    Proactive->>Agent: 注入记忆索引（Webhook 场景强制只读工具）
    alt 无需打扰（输出 "[NO_OP]" 或调用 timo_proactive_noop）
        Proactive-->>Inbox: 静默结束（0 消息，不入待我处理）
    else 需要汇报结论
        Proactive->>Outbox: 入队（校验 past_reports 去重与免打扰时段）
        Outbox->>Chat: 到期投递（低优更新合并为定期摘要）
    end
```

---

## 4. 关键工程与安全契约

1. **细粒度运行流与主账本分离**
   - 执行器实时产生的 Thinking、工具参数、终端输出与 Patch Diff 写入 `~/.timo/runs/<taskId>/<runId>.ndjson`，通过 `/api/tasks/:id/runs/:runId/stream` 按需推送，**绝不写入 `task_events` 主表**，也不穿透到主对话。
2. **声明式独立验收（防模型幻觉报喜）**
   - 任务交付前由 `VerificationPipeline` 在干净检出目录按约定步骤独立取证（`command_check`、`platform_mr`、`log_citation`、`human_signoff`）。任一仓库出现新提交即自动令旧证据失效。
3. **本地文件权限与凭据隔离**
   - `~/.timo` 与 `~/.timo/memory/` 目录权限 `0700`；SQLite、Unix Socket、锁文件、凭据文件、记忆文件与二进制制品权限 `0600`。
   - `~/.timo/blobs/` 严格按原始 `Uint8Array` 读写；业务凭据仅由本地 Capability MCP Gateway 持有，Worker 子进程环境变量强制剥离敏感 Token。
4. **不可信输入防注入与路径防逃逸**
   - 后台 Worker 与外部 Webhook 触发的 `ProactiveEventRunner` 对个人记忆强制只读；`timo_read_knowledge` 使用 `realpathSync` 校验规范路径并有界读取，拦截软链接目录逃逸。
   - `POST /api/webhooks/:source` 使用原始请求字节流执行 Fail-Closed HMAC-SHA256 验签。
