# Timo 技术设计与代码结构

本文面向需要阅读源码、排查问题或参与开发的贡献者，说明技术选型、模块目录结构、关键异步时序与安全工程契约。

---

## 1. 技术选型

遵循 **“单进程轻底座、零额外重依赖、事件驱动 + SQLite 账本、极简黑白 Web”** 原则：

当前面向可信仓库的单用户本地运行。原生 CLI 的文件/网络访问权限由其 Runtime 与操作系统控制；工作目录隔离、MCP 门禁和环境过滤不构成完整宿主沙箱。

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
│   ├── sandbox/         # SandboxProvider / SandboxPool 执行沙箱抽象与可用性路由（本地 + 预留云端）
│   ├── service/         # TaskService、TaskRunner、MainChatRunner、Handoff 与 serve 守护进程入口
│   ├── skills/          # 跨执行器统一 Skill 注册表与导入/再同步
│   ├── store/           # SQLite 迁移、TaskStore、ChatStore、ArtifactStore、AttachmentStore 与定期存储维护 GC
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
   - 二进制制品按原始 `Uint8Array` 读写；受管凭据由 Capability MCP Gateway 持有，Worker 环境剥离已识别的业务 Token。验收命令使用最小环境与临时 HOME，不继承业务 Token、SSH Agent、Node 注入选项或全局 Git 配置。
4. **不可信输入防注入与路径防逃逸**
   - 后台 Worker 与外部 Webhook 触发的运行不能通过受管工具修改个人记忆；本机原生工具仍须信任。`timo_read_knowledge` 使用 `realpathSync` 校验规范路径并有界读取。
   - 配置 Webhook 密钥后，`POST /api/webhooks/:source` 使用原始请求字节进行 HMAC-SHA256 验签，缺失配置值时拒绝请求；该路由仍受本机控制面认证保护。

## 5. 恢复合同与执行环境边界

- `task-recovery.ts` 定义持久验收快照与恢复失败收口，`task-progress.ts` 将持久任务事实映射为用户进展，`verify/command.ts` 统一验收环境与进程生命周期。它们均不实现 Agent Loop。
- 原生后台运行的内存会话不能作为跨进程恢复依据。重启先撤权，再把当前 HEAD、未提交修改和未跟踪文件复制到新执行代次。旧代次的迟到事件不得覆盖当前状态。不能恢复时显示一次阻塞，保留原目录。
- 进入 `verifying` 前原子保存 `{runId, generation, briefVersion, repos, plan, assistantText}`。恢复直接验证冻结 SHA；结果必须匹配代次和约定版本，终态任务拒绝迟到完成回调。验收进程支持停止与 TERM→KILL 收口。
- 同一持久输入的任务派发、定时器和通知使用稳定幂等键。通知正文与投递回执同事务落盘，避免崩溃重复汇报。事件失败有退避，重试耗尽的后台跟进产生一次可见通知。

### 执行器与 Provider

现有 Runtime 的模型 Provider 由对应 CLI 配置与认证，Timo 负责探测和选择。新增 Runtime 应实现 `ExecutionAdapter` 并验证流式输出、失败、取消、续接及受管工具支持；不能仅凭二进制存在宣称模型调用可用。

### 云端 Worker / 沙箱（尚未实现）

本机绝对 `cwd`、回环 MCP 地址和依赖软链接不能直接用于云端。后续接入需在现有 Adapter 合同之外提供：

1. 执行环境与能力声明，区分本机、远程节点、沙箱以及其文件/网络权限。
2. 持久远端运行引用及幂等启动、查询、取消、续接，断网后不能盲重发。
3. 精确 Git SHA / 快照上传、结果制品清单与摘要核验，避免依赖本机共享路径。
4. 短期受限的远端工具身份、撤权与传输认证，不开放本机管理 API 到公网。
5. 独立验收环境和任务总预算，覆盖远端资源、会诊、重试与退出清理。

云端能力只有在真实环境通过断网恢复、旧运行撤权、制品一致性和独立验收后才可标为可用。当前界面不提供未实现的云端选项。


## 协作评审接口

`POST /api/tasks` 与总助理派单工具的只读分析支持 steps。HTTP 示例：

```json
{"kind":"review","requestId":"sample-review","executorId":"codex","requestText":"复核方案","steps":[{"id":"logic","requestText":"检查逻辑"},{"id":"compat","requestText":"检查兼容性"},{"id":"verify","dependsOn":["logic","compat"],"requestText":"逐条验证发现"}]}
```

子任务可选 executorId。详情 reviewSteps 展示依赖、执行器、状态和待答问题。Worker 调用 timo_ask_coordinator({question,needsDecision})，默认只查约定，确需用户决定才设为 true。通过 POST /api/tasks/:id/answer 提交 questionId、answer，按问题编号防重复。

定时器 missedRunPolicy.strategy 默认 always，恢复后补一次。skip 允许一分钟调度抖动，latest 只补有效期内最近一次，graceMinutes 默认 180。已入队事件在消费前再次核对过期时间。
