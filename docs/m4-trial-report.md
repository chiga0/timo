# M4（Sprint 6）真实日常试用与效率度量初报（S07）

本报告记录 2026-11-27 在 macOS arm64（Node `v24.15.0`）上针对 `timo` 仓库自身开展的 3 轮真实自用试点（Dogfooding #1、#2 与实机跨执行器交接 #3），并建立可持续采集的 `GET /api/metrics`、`timo metrics` 与 Web 侧栏「效率度量（S07）」面板。

## 1. 实机试点汇总

| 序号 | 任务 / Task ID | 证据类型 | 执行器与版本 | 端到端耗时 | 交付结果与验收 | 人工打断 | 费用 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| #1 | 实现 Sprint 5 Step 5.1 快照交接（`d7ae0ae6`） | `REAL`（Web 下单 + 真实 `qwen-code`） | `qwen-code 0.25.3` | ~135s（首轮编码） | 产出 `src/workspace/handoff.ts`、`WorkspaceManager.handoff()`、`test/handoff.test.ts`（147/147 通过，合入 `6b8dfb7`）；暴露了干净验收目录 `node_modules/` symlink 未链接的环境缺陷并即刻修复 | 0 | 未知（未计量，不记零） |
| #2 | 补齐 `timo handoff` CLI 与单测（`0806b910`） | `REAL`（Web 下单 + 真实 `qwen-code` + 独立干净检出验收） | `qwen-code 0.25.3` | ~229s | **首次零干预全自动 `completed`**（`verdict: "verified"`, `exitCode: 0`, `productionDeployed: false`，158/158 通过，合入 `dd06706`） | 0 | 未知（未计量，不记零） |
| #3 | 实机跨执行器不可变交接 + 僵尸旧写者反例（`916950da`） | `MIXED`（真实 `qwen-code` + 真实 `pi` + 真实网关/Worktree；临时仓库无外部 MR 平台） | `qwen-code 0.25.3` → `pi 1.6.0` | 52.4s | `g1 → g2` 迁移未提交编辑与 `handoff-note.txt`，旧 Token 返回 `403 GENERATION_REVOKED`，`g2` 零污染完成独立 `command_check` 验收（详录见 [M3 交接证据](m3-handoff-evidence.md)） | 0 | 未知（未计量，不记零） |

## 2. 试点发现并修复的缺陷分级

### 阻塞交付（P0，已修复）
- **干净验收目录缺少 `node_modules`**：`.gitignore` 中的 `node_modules/` 带尾斜杠仅匹配目录而不匹配符号链接，导致 `WorkspaceManager.materializeCleanCheckout()` 未链接依赖、`command_check` 报 `tsc: command not found`。已在 [manager.ts](../src/workspace/manager.ts) 与 [pipeline.ts](../src/verify/pipeline.ts) 补齐检测与只读依赖软链，在实机验证中一次性通过。

### 影响效率（P1，已修复）
- **`pi 1.6.0` JSONL 新增 `message_end` 与 `message_update` 事件类型**：已在 [pi.ts](../src/adapters/pi.ts) 补齐解析并接通逐字流式增量；
- **Web 无法直接下发代码交付任务**：已补齐 [Composer.tsx](../web/src/components/Composer.tsx) 工作区匹配/交付入口与 [cli.ts](../src/cli.ts) `timo create --repo` / `timo handoff` / `timo metrics`。

### 体验优化（P2，已修复）
- `1280×800` 下 `.shell` `height: 100dvh` 叠加 `46px` Topbar 导致底部 `交办` 按钮溢出：修复为 `calc(100dvh - 46px)`；
- 主对话 `已接单` 长 JSON 导致横向滚动条：增加 `overflow-wrap: anywhere`；
- Inspector「实时运行流」停留在顶部不自动追随最新事件：补齐自动滚底。

## 3. 历史试点观察边界（2026-11-27）

- **历史证据覆盖**：上述实机记录覆盖 `qwen-code` 与 `pi`，其余执行器的接口实现和自动化测试不等同于同版本真实日常验收；整体可用性以第 4 节复审边界为准。
- **待真实样本补齐项**：
  1. 样本量目前为 3 单低风险任务，尚需目标用户在日常工作周内积累同任务、同预算的「Timo vs 手工切终端」手工基线对照数据（可直接调用 `renderS07ComparisonReport()` 与 `timo metrics` 生成）；
  2. 真实外部 GitHub / 企业 Git 试验双仓的双 MR + 真实 CI 轮询尚未在获准外网仓库账号上跑过 `REAL` 全链（当前 S01/S04/S05/S06 外部平台部分均为 `FIXTURE` 通过）。

## 4. S09 本地可靠性、自动跟进与产品清晰度复审（2026-12-10）

### 修改/新增文件清单与范围

- 恢复与完成门禁：`src/service/{runner,task-service,task-handoff,task-recovery,task-progress,chat-runner,serve,runner-prompts}.ts`、`src/store/tasks.ts`、`src/workspace/manager.ts`。
- 验收进程：`src/verify/{command,pipeline}.ts`、`src/adapters/execution.ts`；仅清理继承环境、支持中止与超时，不将本机进程描述为安全沙箱。
- 自动跟进与幂等：`src/always-on/{event-inbox,message-outbox,proactive-runner,timers}.ts`、`src/gateway/{chief-tools,mcp-gateway,tools}.ts`、`src/watchdog/{monitor,triage}.ts`、`src/auth/inbox.ts`、`src/http/routes.ts`。
- 页面与默认启动：`web/src/components/{SettingsView,Sidebar,TaskDetailView,TaskTimeline,Thread}.tsx`、`web/src/{api,status}.ts`、`src/{config,cli}.ts`、`.env.example`。
- 文档与回归：`README.md`、`README_EN.md`、`SECURITY.md`、`docs/{architecture,technical-design,acceptance,m4-trial-report}.md`、`docs/product.html`、`test/{reliability,http-port,watchdog}.test.ts`。

关键修复包括：运行中重启采用新执行代际并保留已提交和未提交改动；验收中重启复用冻结候选，不再次调用模型；停止验收会终止命令，迟到结果不得复活任务；重试不重置预算、不绕过审批；未知外部效果阻止完成和盲目重试；后台事件退避、最终失败可见，重复唤醒不重复建任务或定时器，消息持久化保持原子性。自动恢复仅在有限次数和原授权范围内进行，不能恢复的事项才升级给用户。

界面改为先说明当前状态、已有进展、下一步和是否需要人处理；原始日志、分支、SHA、路径和高级模型设置折叠。普通对话、单卡任务、已完成不入待处理等产品不变量保持不变。未增加自研 Agent Loop，也未增加名义上的云端 Worker 选项。

### 实际运行的命令与版本

- macOS；Node `v24.19.0`；TypeScript `5.9.3`；`qwen-code 0.26.1`；真实运行模型为 CLI 返回的 `DeepSeek-V4.1-Flash-1017`。
- `npm run typecheck`：通过；`npm test`：252 项，通过 252、失败 0、跳过 0；`npm run build`：通过；`git diff --check`：通过。
- 构建仍提示部分前端 chunk 超过 500 kB；属于加载体积优化项，本轮浏览器未观察到功能失败。
- 新增回归覆盖：凭据环境剥离、超时强杀与取消、原生执行重启、验收重启、停止后迟到回调、交接期间旧回调、预算保持、审批不可跳过、未知外部效果门禁与核查后恢复、事件退避及失败通知、消息事务回滚、重复调用幂等、进展摘要和默认 Web 端口。

### 实机验收观察

全部任务数据位于仓库外临时目录，使用合成样例仓库、测试 Git 身份与测试服务认证；未写入真实账号配置或生产任务库。

| 场景 | 类型 | 观察 |
| --- | --- | --- |
| Web/API 交办修复合成加法函数，真实 CLI/模型执行并提交候选，独立干净检出测试 | `REAL`（合成业务数据） | 任务 `8e4098d4-19ef-4212-83f6-a09f170ae398` 完成；2 项样例测试通过；源仓库 HEAD 不变且干净；待处理为 0。 |
| 第二次真实任务，在持久化 `verifying` 后对本轮测试服务执行 `SIGKILL`，以同一测试目录重启 | `REAL`（合成业务数据与故障注入） | 任务 `d5711975-0352-4763-9f7d-7351692d8f0e` 自动完成；执行记录仍为 1 次，未再次调用模型；原候选独立验收通过；待处理为 0。 |
| 最新构建的真实浏览器目视验收 | `REAL` | 主对话每任务只有一张卡，完成结论直接展示；详情进展和“无需操作”清楚可见；路径/版本/原始输出折叠；模型配置默认收起；工作日 09:00 跟进可创建、展示下次时间并暂停；本轮页面无 console error。 |
| 原生恢复、替换执行器、外部效果核查与重试边界 | `FIXTURE` | 自动化测试使用临时仓库、合成适配器与事件覆盖反例；不等同于所有 CLI/平台实机验收。 |

### 已知限制、未覆盖项与退出判断

- **满足本轮退出条件：YES**，范围为本机常驻服务、可信本地仓库、单用户日常试用；本轮未再发现该范围内阻塞基本交付的确定性缺陷。这是有限样本的工程判断，不是无人值守生产 SLA。
- **`NOT_RUN`**：多周连续运行、真实外部 MR/CI 全链路、所有 Provider/CLI 同版本端到端验收、真实云端 Worker/Agent 沙箱。云端执行尚未实现，扩展合同见 `technical-design.md`。
- Worktree 和 MCP 权限不提供宿主机文件/网络隔离；外部 CLI 仍以本机用户权限运行，只应接入可信任务和仓库。验收环境白名单不能替代 OS 沙箱。
- 自动跟进依赖服务在线，本机休眠时不会执行；语义走偏不能被文件数/时限规则完全识别；达到恢复预算、红线审批或外部效果未知时仍需用户决策。
- 交接中途崩溃等缺少安全恢复条件的情况会明确失败并保留文件，不保证所有崩溃窗口都能无感续跑。
- 部分控制面模块仍较大，后续可按恢复、验收和调度边界继续拆分；本轮优先修复可复现故障，未进行无关架构重写。未据此更改整个里程碑状态。
