# 业务概念与领域模型

Timo 的核心业务单位是 **Task**。所有关键状态通过 **追加式事件日志（`task_events`）+ 物化投影** 持久化在 `~/.timo/timo.db`（SQLite WAL）中。

一个 `ChatSession` 保存单个话题的聊天记录与任务卡引用，删除会话不影响后台 Task；一项 Task 可以跨越零个或多个仓库、多轮修复、跨执行器交接（`g1 → g2`）以及数天的异步等待。

---

## 概念关系图

```mermaid
erDiagram
    CHAT_SESSION ||--o{ CHAT_MESSAGE : "会话时间线"
    TASK o|--o{ CHAT_MESSAGE : "任务卡引用"
    STANDING_POLICY ||--o{ GRANT_REVISION : "约束自动批复范围"
    TASK ||--|{ TASK_EVENT : "不可变事件流"
    TASK ||--|{ BRIEF_REVISION : "目标与禁止项版本"
    TASK ||--o{ GRANT_REVISION : "授权快照"
    TASK ||--o{ EXECUTION : "执行代次与 Fencing Token"
    EXECUTION ||--o{ WATCHDOG_SIGNAL : "活性/循环/漂移信号"
    TASK ||--o{ RESOURCE_BINDING : "关联仓库或日志"
    RESOURCE_BINDING ||--o{ CHECKOUT : "独立 worktree 快照"
    TASK ||--o{ OPERATION : "外部写意图与幂等键"
    TASK ||--o{ CANDIDATE : "冻结候选制品"
    CANDIDATE ||--o{ VERIFICATION : "独立验收证据"
    TASK ||--o{ DEFERRED_CALL : "挂起待批工具调用"
    TIMER ||--o{ EVENT_INBOX : "定时唤醒投递"
    MEMORY_META ||--o{ MESSAGE_OUTBOX : "已汇报去重与节流"
```

---

## 核心实体说明

### 1. 对话与任务主干
| 概念 | 说明 |
| --- | --- |
| **ChatSession / ChatMessage** | 按话题隔离的主对话会话与消息流；普通问答留在这里，派发的后台任务以单张 `task_card` 嵌入。 |
| **Task / TaskEvent** | `TaskEvent` 是追加式事实源（带单调 `seq` 与幂等键，支撑 SSE 断线重连）；`Task` 是同事务维护的当前状态视图。 |
| **BriefRevision** | 任务约定版本（目标、必须项、禁止项、验收计划、预算与期限）；需求改口递增版本号并保留历史。 |
| **Execution / RunReference** | 一次执行代次（`g1`, `g2`...），绑定执行器、独立 worktree 路径与专属 `fencingToken`；停止或换代时旧 Token 立即作废。 |
| **ResourceBinding / Checkout** | 任务关联的仓库或文档目录；`Checkout` 记录精确 `baseRef`/`baseSha` 与当前代次的独立 worktree 路径。 |
| **Candidate / Verification** | 冻结的交付候选（多仓 SHA 组合或日志结论 JSON）及其独立验证结果（`pass / fail / unknown`）；新提交自动令旧证据 `stale`。 |
| **WatchdogSignal / BudgetEntry** | 一级 0-Token 看门狗告警（`stall` / `loop` / `soft_deadline` / `scope_drift`）与全树耗时/费用累计（缺失记未知，换引擎不重置预算）。 |

### 2. 权限、外部写与挂起恢复
| 概念 | 说明 |
| --- | --- |
| **StandingPolicy / GrantRevision** | 常设委派策略（Tier 0 静默放行 / Tier 1 总助理代批 / Tier 2 红线待人拍板）与每次授权变更的不可变快照。 |
| **Operation / Attempt** | `Intent-Before-Effect` 外部写记录（稳定幂等键 + 尝试回执）；响应丢失进入 `effect_unknown`，禁止盲目重发。 |
| **DeferredCall** | Worker 触及 Tier 2 红线或被 `RiskClassifier` 升级拦截时落盘的工具调用现场（工具名、参数、代次），用户批准后精准续接。 |

### 3. 持续在线（Event Inbox / Timers / Memory / Outbox）
| 概念 | 说明 |
| --- | --- |
| **EventInbox** | 持久化事件收件箱（`event_inbox`），统一接收主对话排队消息、Timer 到期事件与 Fast-Ack Webhook；支持来源去重与单 `inboxKey` 租约锁。 |
| **Timer** | 唤醒定时器（`timers`），包含一次性跟进闹钟（`followup`）与 5 字段 Cron / 周期巡检（`schedule`）；0-Token 扫描写入 `event_inbox`。 |
| **MemoryMeta** | 分层记忆索引（`~/.timo/memory/` + `memory_meta`），管理 `instructions`（常驻准则）、`note`（按需索引）、`past_reports`（去重日志）与 `task_progress`。 |
| **MessageOutbox** | 面向用户的消息外发缓冲（`message_outbox`），负责夜间免打扰延后、低优摘要合并与重复汇报抑制，绝不写入「待我处理」。 |

---

## Task 状态机与等待语义

```mermaid
stateDiagram-v2
    [*] --> Accepted
    Accepted --> Running
    Accepted --> Waiting
    Running --> Waiting : "红线审批 / 等 CI / 效果未知 / Watchdog 挂起"
    Waiting --> Running : "获批原地恢复 / 对账恢复"
    Waiting --> Verifying : "CI 与外部条件就绪"
    Running --> Verifying : "提交需独立验收的候选"
    Running --> Completed : "只读分析已生成报告"
    Verifying --> Completed : "全部必须项通过且版本匹配"
    Verifying --> Running : "预算内反馈修复"
    Verifying --> Waiting : "需人工签字或输入不完整"
    Accepted --> Stopping
    Running --> Stopping
    Waiting --> Stopping
    Verifying --> Stopping
    Stopping --> Stopped : "旧代次撤权并核实外部效果"
    Running --> Failed
    Verifying --> Failed
```

`Waiting` 状态必须携带明确的原因（`waitingReason`）：
- `needs_human_decision`：触及红线权限、需求歧义或高危变更 Diff 待确认；
- `needs_cos_triage`：Watchdog 触发异常，等待总助理会诊纠偏；
- `waiting_external_ci`：0-Token 后台轮询外部 CI / 平台作业；
- `waiting_local_host`：任务标记为 `local_only` 且本机离线，等待本机上线后自动恢复（不进入待我处理，也不上传远端）；
- `effect_unknown`：外部写回执丢失，待按原操作 ID 核查；
- `runtime_unavailable` / `auth_expired` / `input_incomplete`：执行器不可达、凭据过期或输入缺失。


## 协作分析、写协作集成与执行观测

`review_steps` 记录父子关系、步骤类型（`review` / `delivery`）、分配仓库（`repos_json`）、上游产物摘要（`upstream_digest`）与依赖；`task_artifacts` 记录每个协作步骤各代次的交付产物。`delivery` 子步骤强制使用独立 `isolated` worktree，全部完成后经 `JOB_INTEGRATE` 在独立集成工作区合并并跑组合独立验收，只有组合验收通过才算父任务 `completed`。

原生执行按 taskId、generation、runId 核对归属。executionObservation 记录启动未确认 start_unknown、运行中 running、失联 lost、停止未确认 stop_unknown、已退出 exited。观测不代表外部效果已确认，仍按原操作对账。`notification_deliveries` 记录外部通知渠道的幂等投递回执与重试次数。
