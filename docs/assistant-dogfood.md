# 个人助理与自主协作实机交付记录

> 历史记录。本文保留当时版本的设计和验证结果。当前工作台固定一个主对话，清屏可恢复，用户用自然语言交办，`/` 只选择技能。定时功能统一为文字提醒和定时交办。现行行为与验收以 [产品设计](product.html) 和 [验收剧本](acceptance.md) 为准。

## 本轮范围和结论

基于 Timo `301fd5f`，按 [产品验收场景](product.html) 检查低干扰首页、专业技能、明确派单、会审、同会话接续、每日简报和有限故障恢复。调研版本、决策与未采纳的复杂度见 [源码与产品审计](assistant-comparison.md)。

**适合的使用范围** 是单用户在可信仓库、明确授权、有限预算内交办工作。已经观察到真实的自动派工、跨代理接手、工作树合并和组合验收。验收程序只对检查到的条件负责。下面的第一轮交付就是类型检查漏掉行为回归的实例。

## 修改与文件清单

| 范围 | 主要实现及回归 |
| --- | --- |
| 技能和会话 | `src/skills/registry.ts`、`src/service/chat-{routing,runner}.ts`、`src/store/{chat,attachments}.ts`、`src/workspace/inspect.ts`、`src/gateway/chief-tools.ts`、`examples/skills/` 和 `test/{skills-worker,chat-routing,attachments}.test.ts` |
| 协作、授权与交接 | `src/service/{review-preset,report-text,task-coordinator,task-handoff,task-queries,task-service,runner,runner-prompts,runner-verification,serve}.ts`、`src/gateway/mcp-gateway.ts`、`src/http/routes/tasks.ts`、`src/workspace/{manager,handoff}.ts`、`src/adapters/{codex,execution,opencode,pi,qwen-code}.ts` 和 `test/{review-preset,coordinated-reviews,executors-extra,reliability,handoff,sprint4-gateway,sprint5,always-on-permissions-outbox}.test.ts` |
| 每日跟进 | `src/always-on/{daily-briefings,timers,proactive-runner}.ts`、`src/http/routes/always-on.ts`、`src/store/migrations.ts`、`src/settings.ts`、`src/config.ts` 和 `test/daily-briefings.test.ts` |
| 工作台 | `web/src/{App.tsx,api.ts,status.ts,styles.css}`、`web/src/components/{Composer,Thread,Sidebar,SettingsView,TaskDetailView}.tsx` 及设置内的 `AssistantTab`、`AlwaysOnTab`、`SkillsTab` |
| 备份与文档 | `src/store/backup.ts`、`test/backup-path.test.ts`、`README.md` 和 `docs/` 中的架构、验收、产品草图、部署、调研及本记录 |

## 实际运行的检查

- **FIXTURE** 使用 Node.js 24.24.0、npm 11.21.3、TypeScript 5.9.3。依次执行 `npm run typecheck`、`npm run build`、`npm test`、`git diff --check`。全套 336 项通过，0 失败，0 跳过，包含 [产品不变量](../test/settings-and-enterprise-git.test.ts)。Vite 报告部分打包文件超过 500 kB。
- **FIXTURE** 增补场景覆盖目录别名与文件链接、无提交重试和预算、未跟踪文件、只读网关、旧结论脱敏、工作区冒名、技能预览和选用、跨会话、附件篡改、六步依赖、两次验收中断重启、任务归属、定时去重、免打扰及取消。每日简报在 `Asia/Shanghai` 和 `America/Los_Angeles` 做过专项验证。
- **REAL** 运行时版本来自 `codex --version`、`qwen --version`、`pi --version` 和 `opencode --version`。分别为 0.179.0-alpha.5.1、0.30.0、1.10.0 和 1.19.6。使用真实 CLI 与模型，开发只使用隔离的服务数据目录、临时仓库、测试 Git 身份和合成材料。
- **MIXED** Chrome 159.0.8154.108 与临时 Playwright Core 1.66.1 驱动实机工作台。检查浅色、深色、390px 窄屏、侧栏切换、未读、会审详情、试用技能保留原草稿、选择交付仓库后补全技能、续办预选执行器、日程设置和设计 HTML。窄屏测得文档宽度与视口同为 390px。未向项目添加浏览器依赖。

## 实机结果

以下编号仅标识临时样本。它们不是用户任务，也不要求保留用户数据或模型调用日志。临时工作树里的提交号只用于比对当时的验收对象。

| 轮次 | 可观察结果 | 判断与处理 |
| --- | --- | --- |
| MIXED · 两人开发 | Qwen Code 自然语言派工，OpenCode 负责代码，Pi 负责文档。总任务 `a278c1a7` 集成到 `716cf3b`，类型检查通过。 | 人工核对发现禁止所有子目录导致默认备份不可用。该候选没有直接采用。 |
| MIXED · 回归修正 | 加入默认子目录、数据库目录及其链接别名、源表记录完整性的独立检查。Codex 改好了文件，但无法写入 Git 工作树的提交元数据。操作员通过 Timo 的交接入口切换至 OpenCode。 | `9bd7bdea` 第二代提交 `6ae4023` 通过行为检查。此轮有人工介入。 |
| MIXED · 自动接手 | 再以已存在的目标文件软链接会覆盖其他文件为题。通过 `/交付` 发送 `82e48dbd`。Codex 连续两次没有提交，Timo 自动保留改动交给 Pi。 | 第三次尝试提交 `d1951f0`，独立验收通过。没有手动换代理、放宽权限或代为提交。最终分支另有备份专项测试，另用临时 SQLite 脚本检查了源数据和四种目标文件。 |
| REAL · 三轮首页会审 | 通过 Codex、Pi 和 OpenCode 分工。前两轮六步均完成，但裁决分别约 4700 字和 2600 字。收紧角色提示、明确用户长度要求后，`1125fa87` 的六份输出长度为 80、89、76、82、82、95 个字符。 | 主卡仅展示裁决，详情可检查提案、互审与修订。输出长度由模型遵守，没有静默截掉异议，也没有对所有模型做硬保证。 |
| MIXED · 长附件和接续 | 首次 OpenCode 对临时目录别名拒读，虽任务完成但报告明确说无法核实。改为规范路径后，`04e5c08a` 获得合成技能标记和超过预览范围的第 733 行校验值。Qwen 收到自然语言续办要求后派回 OpenCode。 | `bf261b51` 带入前次有限结论，答出相同编号，未再次读取附件。普通能力咨询留在会话。不能把只读报告已返回等同于事实已验证。 |
| MIXED · 自主产出并试用技能 | Qwen 通过自然语言自动将 `0fa86240` 分给 Pi 与 OpenCode。各自提交 `2001ce0`、`1f18ddd`，约 74 秒后自动合并至 `0587bd7`。独立脚本同时读取两个文件，核对格式、范围、长度及必需字段。 | 开发与验收无需接管。整理示例文案后逐项导入，Pi 将明确的客户截止时间列在首位，OpenCode 正确判定仅靠类型检查不足以证明备份行为。两个示例都保留为可选安装。 |
| MIXED · 到点投递 | Qwen 登记过上海天气 10:00 和工作 10:30。另用实际时钟把两个临时计划定在同一分钟，切走会话等待调度。 | 工作简报和真实 Open-Meteo 天气预报分别在计划时间后约 0.5 秒和 3.1 秒到达。目标会话各一条，另一会话零条。没有等到上午原时间。 |
| MIXED · 会审途中重启 | `4da70d2e` 的提案 B 已完成、提案 A 与 A 对 B 的审查正在执行。向隔离服务发送 SIGTERM，停机约 76 秒并跨过一次预订的工作简报，使用同一数据目录恢复。 | 提案 B 只执行一次，两项受中断的工作各换代一次。六步全部完成，共用 8/10 次额度。原会话一张任务卡，简报只补发一次，待处理为空。最长一份分步报告 103 个字符，略超目标。 |
| MIXED · 进展显示 | 重启演练中发现父任务显示的最近活动仍停留在创建时间。修正后让 Pi 和 Qwen Code 并行评估活动时间能否证明任务健康。 | 在 `1af75f2a` 的 0/2、1/2 两个阶段均观测到总卡活动时间更新。两名 Worker 都指出最新记录会掩盖另一项停滞。详情已补充每一步的活动时间，Chrome 实测重启后的会话只有一张任务卡，详情显示六个不同的时间。仍须结合进度、预算与独立检查判断是否健康。 |

## 退出条件与保留边界

- **YES** 本轮的有限协作、主对话低干扰、明确派工、技能试用、同话题续办、定时投递与重启恢复都有实际样本。验证没有使用真实业务数据库，测试日程均取消，未向用户账户安装样例技能。
- **NOT_RUN** 多日或整周无人值守、宿主机断电、跨主机接管、生产数据、真实外部写入、生产通知送达、完整图片识别、T3 交接和真实用户群可用性实验。没有改动里程碑状态。
- **保留限制** 天气查询会发送城市、经纬度给 [Open-Meteo](https://open-meteo.com/en/terms)，免费服务用于个人非商业场景。工作简报只涵盖 Timo 内部状态，不自动读邮件或日历。准时运行需要常在线主机。真实 CLI、插件、模型供应商与已授权工作区各有边界，不能把命令行参数视作宿主沙箱。技能安装也不自动解决依赖或账号授权。
- **下一轮优先级** 在独立主机运行更长的低频试验，测量误派单、遗漏、无进展、补发重复及每项成果的执行成本。保持任务级停止条件，外部效果不明确时先对账，不通过反复提交探测是否成功。
