# Timo 架构与运行机制

Timo 是单用户、本地优先的个人助理。本文描述支撑主对话、后台交办、授权和汇报的控制面，以及首批能力的实现边界。

| 层次 | 职责 | 首版落点 |
| --- | --- | --- |
| 助理与任务控制面 | 按用户配置接单、持久记录任务、跟进、发出人工决策请求、汇报结论 | 主对话、Task、Inbox、授权、账本、执行器接续 |
| 内置任务路径 | 按意图选择运行资源、允许的操作及完成条件 | `review` 为只读分析，可零仓运行。 `repo_delivery` 使用 Git worktree 和独立验收。 `sse_log` 使用冻结日志与引用核验。 |
| 个人配置 | 提供当前用户可用的执行器、工作区、知识源、Skills 和平台连接，并由策略定义委派范围 | 复用现有 Settings 和 Standing Policy。Skills 提供工作方法。受管工具的权限和外部写入由控制面校验。 |

已完成的只读分析提供报告及所引用的依据，程序仅检查报告有内容。独立验收标记用于执行了适用验证流程的任务。邮件、日历等外部写入应在各自连接器具备授权校验和效果回执后开放。

### 接入下一类能力时的验收

同一份服务端能力清单供 `GET /api/capabilities`、主对话上下文和 `timo_list_capabilities` 使用。它基于已保存配置、执行器最近一次探测和当前进程已注册的工具生成。设置展示默认执行器的状态，正在运行的对话按本轮选中的执行器读取清单。清单只包含名称、状态和凭据是否配置等元信息。开发环境 PR / MR 的策略预览使用目标工作区名称，具体授权仍由任务网关核对。

主对话的显式派发与 `timo_delegate_task` 共用执行器和 Git 目标预检。主助理通过 `requiredCapabilities` 声明用户明确要求的外部操作。对于仓库交付，已绑定的企业 Git 连接缺失凭据、当前开发环境策略明确拒绝、或外部操作无后端时，派发在落盘前失败。需审批的能力继续走任务授权流程。GitHub 使用本机 gh，实际账号和网络情况在使用时确认。清单刷新读取当前配置及最近探测结果。

用两份独立配置验收。一份只有合成知识资料和执行器，能完成零仓分析。一份增加研发工作区、Skills 和连接，能交办仓库任务并反馈缺失配置。只读任务当前由提示词约束原生执行器，宿主级只读挂载、网络和身份隔离需要单独验证。

核心设计原则如下：
- **绝不自研 Agent Loop / Harness**：模型推理循环、上下文压缩、文件编辑工具与原生重试全部直接复用成熟外部执行器（Codex CLI、OpenCode、Pi，以及作为可选外部适配器的 T3 Code）。
- **控制面与执行面解耦**：Timo 自主掌控业务任务账本、总助理分级委派授权、两级 Watchdog 巡检、多仓 Worktree 与不可变交接、受控能力网关（Capability MCP Gateway）、独立验收门禁以及独立 Web 控制台。
- **事件驱动 + 持久化账本**：在线态由进程内 `EventBus` 毫秒级事件驱动前端 SSE 与状态机 Reactor；断线、休眠或崩溃后由持久化事件日志与 Outbox 补查兜底，不把内存事件流作为唯一事实来源。

## 系统总览

```mermaid
flowchart TD
    U["用户"] --> WEB["Timo 独立 Web 工作台（shadcn 极简黑白）"]
    U --> CLI["Timo CLI"]

    subgraph Daemon["Timo Local Daemon（单进程）"]
        API["HTTP + SSE 控制面（Unix Socket + Loopback）"]
        COS["Chief of Staff · 总助理（分级授权 + 写操作 Diff 确认）"]
        BUS["TypedEventBus + Reactor（实时事件驱动）"]
        LEDGER["SQLite WAL（事件日志 + 物化投影 + Outbox）"]
        WD["Watchdog（一级 0-Token 心跳/循环监测 + 二级总助理会诊）"]
        WS["Workspace Manager（自主多仓 Worktree + 不可变快照交接）"]
        GW["Capability MCP Gateway（工具裁剪 + Fencing Token + 幂等）"]
        VER["Verification Engine（声明式独立验收管线）"]

        API <--> LEDGER
        API <--> BUS
        API <--> COS
        COS <--> LEDGER
        LEDGER --> BUS
        BUS --> WD
        BUS --> VER
        WD -->|"异常唤醒会诊/纠偏"| COS
        LEDGER <--> WS
        GW <--> LEDGER
    end

    WEB <-->|"REST + SSE 实时流"| API
    CLI <-->|"HTTP over Unix Socket"| API

    subgraph Runners["统一 ExecutionAdapter（复用成熟原生 Harness）"]
        R1["Codex CLI Adapter"]
        R2["OpenCode / Pi Adapter"]
        R3["T3 Code Adapter（可选外部进程）"]
    end

    BUS -->|"标准化 Handoff Capsule"| Runners
    Runners -->|"归一化 RunStreamEvent（支持 Live 透视）"| API
    Runners -->|"仅暴露当前授权工具 + Fencing Token"| GW
    GW -->|"系统 Keychain / CLI 领取凭据"| EXT["Git / MR / CI / 日志 / 云平台"]
    LEDGER -->|"0-Token 外部状态轮询（Outbox）"| EXT
```

## 责任边界与系统分工

| 责任方 | 决定或掌控什么 | 以什么作为事实来源 |
| --- | --- | --- |
| **用户** | 制定总助理的常设委派策略（Standing Policy）、红线清单、最终业务取舍与高危审批 | 常设策略、显式批准/拒绝记录、最终合并/发布决策 |
| **总助理（Chief of Staff）** | 自然语言接单、排优、聚合汇报；在 Standing Policy 范围内**自主批复 Worker 的常规权限**；接收 Watchdog 异常警报进行纠偏或换执行器；对高危写操作向用户推送 Diff 确认卡 | 原始请求、Standing Policy、任务当前投影、Watchdog 诊断摘要 |
| **Timo 控制面（Daemon）** | 独占推进业务 Task 状态、持久化事件账本、执行代次与 Fencing Token、多仓 Worktree 生命周期、能力网关门禁、0-Token 外部轮询与独立验收 | 追加式 `task_events`、物化投影、操作意图与回执、冻结制品与验收证据 |
| **外部执行器（Codex / OpenCode / Pi / T3）** | 负责 Agent Loop、模型推理、上下文压缩和任务执行；向 Timo 回传归一化实时执行流 | 原生会话引用、实时运行流日志、候选文件或提交 |
| **外部平台与验收端** | 实际执行 MR/CI/日志/云操作；在独立干净环境中验证冻结候选 | 平台上的 MR ID、精确 head SHA、CI 状态、独立验证器原始输出 |

## 唯一主入口与双通道控制面

首版正式确立**独立 Timo 本地 Web 工作台**为主交互面（详见 [产品设计与极简原型](product.html)），CLI 共用同一套 HTTP 控制面 API。外部执行器不再承载 Timo 的主对话界面。

为兼顾自然语言的便捷性与工程操作的零幻觉，控制面严格区分两条通道：
1. **确定性操作通道（0 LLM、0 Token）**：审批按钮（批准/拒绝）、停止任务、撤销授权、平台对账、展开原文证据、查看实时运行流与人工纠偏注入——全部由 UI/CLI 直接调用控制面 REST API 写入事件，不经过大模型。
2. **对话式总助理通道（复用轻量现成 Runtime + 受控工具）**：
   - **只读查询直接答**：查进度、查待决事项、跨任务汇总；
   - **普通建单直接落盘**：在 Standing Policy 范围内创建新 Task 并返回任务卡；
   - **高危变更两阶段确认（Propose → Commit）**：凡涉及需求改口、扩大红线权限、撤销授权或停止任务的自然语言指令，总助理先生成一张带明确 `Task ID` 和前后对比的 **Amendment Diff 确认卡**，防止多任务并发时指代串台，由用户点击确认后生效。

### 主对话会话与历史

同一个 Timo 可以保存多个话题会话。聊天正文、附件引用和任务卡归属于发起会话，模型只读取该会话内早于本轮的历史。助理配置、知识源、Skills、后台 Task 及「待我处理」全局共享。只有用户显式创建、切换或删除会话，删除移除该会话及消息，已交办任务继续独立运行。输入草稿按会话保存于当前浏览器页面，送出仓库交付需要明确动作。每个会话最多生成一条回复，整个控制面同时回复最多两个会话。

SQLite 迁移将旧的主对话历史保留在一个会话内。分页以消息时间与行序作为稳定游标，前端保留已加载的历史，按当前会话接收实时消息，并忽略切换后迟到的请求。原生 MCP 与 HTTP 桥共享一次对话签发的会话、执行器和模型上下文。

## 注意力防火墙（Attention Firewall）

为防止收件箱退化为堆满子步骤日志的不可读信息流，架构层面强制执行 4 条硬约束：

1. **写入通道职责分离**：Worker 与后台调度器无权向“主对话”或“待我处理（Inbox）”刷屏写过程日志。所有过程遥测（读文件、跑命令、重试、CI 排队、总助理自动批复的常规权限）仅沉淀在任务执行流中，按需进入单任务详情页查看。
2. **严格分级事件穿透**：`DECISION_REQUIRED`（触及红线、无自动化验收命令需人工签字或必须人做选择）与 `TASK_BLOCKED_FINAL`（预算耗尽、连续同错或外部效果未知，系统无法自行收敛）进入左侧固定置顶的「待我处理」；`DELIVERY_VERIFIED`（独立验收通过或只读评审完成）直接在主对话单张任务卡内原地呈现最终结论并静默收口，**绝不进入「待我处理」**。
3. **单任务单卡 Upsert + 禁止子任务冒泡**：主对话任务卡与「待我处理」均按 `(taskId, decisionKey)` 原地更新，不重复追加；跨多仓、多子步骤的进展永远聚合在父 Task 下。
4. **默认静音，按需进入单任务详情页（Progressive Disclosure）**：采用极简二栏布局（左侧导航 + 宽敞主视图切换），彻底告别拥挤窄抽屉；点击任务卡「查看详情 →」或左侧任务项，即可切换至单任务详情页查看不截断的完整 Markdown/Mermaid 结论、实时执行进展时间线、运行中纠偏（Steer）与折叠式独立验收证据。

### 未读结果

后台完成事件沿用通知表保存。全局「未读结果」按任务聚合，显示数量和最近结论。查看详情或手动标为已读后，SQLite 保存已读回执。同一任务的历史重复回执不会再次提示，浏览器可保存关闭提醒的偏好。「待我处理」继续用于需要人工决定或排障的事项。

仓库交付先冻结候选提交，再比较候选与基线的 Git 树内容。所有仓库都无内容改动时，返回 `no_committed_changes`，按现有预算进入修复或终止。空提交也按无改动处理。其他要求仍由任务验收计划验证。

## 三层分级委派授权与能力网关

为了既保安全、又不让权限校验演变成“简单任务来回报错十几次”的效率灾难，采用**分级委派 + 工具裁剪 + 原地挂起**机制：

1. **三层授权体系（Standing Policy → Chief of Staff → Worker）**
   - **Tier 0（默认静默放行）**：worktree 内读写、本地单测与构建、已注册预发日志只读、CI 状态查询。
   - **Tier 1（总助理自主批复范围）**：用户在 Standing Policy 中预授给总助理的范围（如给指定开发仓提交 PR、在任务预算内补充开发/预发只读权限）。Worker 缺权时上报总助理，总助理校验策略后**直接签发新 `GrantRevision` 并原地恢复 Worker**，记入审计流，不打扰人。
   - **Tier 2（永久红线，必须请示用户）**：生产写操作与发布、合并主干分支、生产敏感数据/全量日志访问、删除云资源、跨未注册仓库或超预算上限。
2. **工具可见性裁剪（Tool Visibility Pruning）**：Capability MCP Gateway 在 `tools/list` 时**只暴露当前 `GrantRevision` 允许的工具**。如果任务禁止发布，Worker 连发布工具的 schema 都看不见，从源头杜绝误调报错和空烧 Token。
3. **缺权原地挂起（Pause & Resume）**：执行中途确需提权时，任务进入 `Waiting` 并完整保留当前 worktree 与上下文，获批后原地续跑，不判失败也不重头返工。
4. **凭据隔离与 Fencing Token**：真实平台凭据由本地网关进程从系统 Keychain / 企业 CLI 领取，不暴露给 Worker 环境变量。每个 Worker 拿到的本地 MCP Endpoint 绑定 `(taskId, generation, nonce)`；一旦停止或换执行器，旧代次 Token 毫秒级作废，网关直接拒绝旧写者的任何外部写调用。

## 两级 Watchdog（看门狗）与异常自愈

解决“任务跑了一小时没动静，不知道是卡死、断网还是走偏”的问题：

1. **一级：确定性 0-Token 看门狗（纯代码定时巡检）**
   - **活性心跳（Stall）**：监测执行器进程存活与事件流静默时长（如超过 3–5 分钟无输出）。
   - **死循环检测（Loop）**：监测连续重复相同失败指纹或反复修改同一文件无进展。
   - **进展超时（Soft Deadline）**：达到软期限仍未产出有效 Diff、候选或外部回执。
   - **范围漂移预警（Scope Drift）**：修改的文件路径或文件数量显著超出任务约定。
2. **二级：总助理按需会诊与纠偏（仅异常触发）**
   - Watchdog 发出异常信号后，将压缩的近期活动摘要交给总助理判断：进程/网络中断则自动重连补查；死循环或走偏则向 Worker 注入纠偏指令（Steer）或触发换执行器接手；确认属于需求歧义或外部阻塞时，再向用户发出结构化求助卡。

## 自主多仓 Worktree 与不可变交接

借鉴 T3 Code 的统一运行时抽象与 Portable Handoff 思想，但由 Timo 自主掌控工作区与交接确定性：

- **自主 `WorkspaceManager`**：直接通过原生 `git worktree` 在 `~/.timo/workspaces/<taskId>/g<generation>/<repo>` 管理零个、一个或多个仓库。逐仓锁定并核对真实 `baseSha`，禁止缺分支时的静默 fallback；显式隔离仓外文件，防止跨任务污染。
- **不可变目录交接（Immutable Workspace Handoff）**：在 Codex / OpenCode / Pi 之间切换执行器时，不依赖脆弱的“证明旧进程树完全死亡”来复用同一可变目录。标准交接顺序为：
  1. 向旧执行器发出中断请求；
  2. **立即作废旧代次 `g1` 的网关 Fencing Token**；
  3. 冻结 `g1` 当前 `git diff` 与未跟踪文件清单，构建新的 **`g2` 独立 worktree 目录**；
  4. 生成协议无关的 **Handoff Capsule**（当前 Brief/Grant、各仓 Diff 摘要、已验证事实、失败假设、已有外部操作 ID、剩余预算）；
  5. 同 Provider 优先原生 Resume，跨 Provider 由新执行器在 `g2` 读取胶囊接续工作。
  即使旧进程残留并在 `g1` 继续写入，既污染不到 `g2`，也无法通过网关操作任何外部平台。

## 外部写入对账、事件驱动与独立验收

- **外部写入顺序（Intent-Before-Effect）**：先在 SQLite 持久化操作意图与稳定幂等键，再调用平台，收到回执即落盘。响应丢失时进入 `effect_unknown`，禁止自动盲重发，必须先按原操作 ID 查询平台真实状态；无法确认则停留未知态交由人核查。
- **0-Token 外部等待**：CI 排队、MR 状态变化由后台 Outbox 定时插件按退避策略轮询（或接收 Webhook），不消耗大模型 Token；状态跃迁后转成内部标准 Event 注入 `EventBus` 驱动后续验收或汇报。
- **声明式独立验收（Verification Pipeline）**：候选提交后，验证器在独立只读/隔离环境中按任务挂载的检查步骤（`command_check` 真实单测/联调、`platform_mr` 精确 head SHA 与 CI 核对、`log_citation` 原文行号校验、`human_signoff` 人工签字项）逐条取证。任一仓库新提交均使旧组合证据自动失效；只有所有必须项通过且与当前约定版本匹配，Timo 才将任务置为 `completed`。具体验收剧本见 [首版验收剧本](acceptance.md)。
