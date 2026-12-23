# Timo 如何借鉴 Multica 与 Orca

> 历史记录。本文保留当时版本的设计和验证结果。当前工作台固定一个主对话，清屏可恢复，用户用自然语言交办，`/` 只选择技能。定时功能统一为文字提醒和定时交办。现行行为与验收以 [产品设计](product.html) 和 [验收剧本](acceptance.md) 为准。

**保留总助理、单张任务卡和现有执行器。** 复杂分析使用有终点的会审，跨轮工作显式引用前次结果。用户只需决定目标、约束和必须拍板的分歧。代理之间如何交接、失败后谁负责收尾，由任务服务记录和检查。

本文对照 [Multica 9a9818f](https://github.com/multica-ai/multica/tree/9a9818ff7fdfce7f1b1db268d014099d7aead126)、[Orca c23b4d4d](https://github.com/stablyai/orca/tree/c23b4d4d9cfe2ebfce5be2121599b9aa9e4e999d) 与 [Timo 301fd5f](https://github.com/chiga0/timo/tree/301fd5f186acbbdbd0cc3415c7127565ce2399c7) 的源码。下文固定链接指向这三个版本，相对链接指向本次 Timo 改动。结论限于实现路径，未比较模型质量、吞吐量或线上可用性。

## 1. 复杂工作由谁收尾

Multica 的 [小队策略](https://github.com/multica-ai/multica/blob/9a9818ff7fdfce7f1b1db268d014099d7aead126/server/internal/service/squad_handoff.go#L17-L38) 支持组长统一派工，也允许成员通过提及直接交接。后者在[处理评论触发时](https://github.com/multica-ai/multica/blob/9a9818ff7fdfce7f1b1db268d014099d7aead126/server/internal/handler/squad_handoff.go#L121-L200)检查交接历史。同一对成员连续往返中，同方向最多三次，每个 Issue 在 24 小时内最多二十次成员交接。超限目标会被拦下，处理器尝试转回组长。Orca 的 [Bot 请求链](https://github.com/stablyai/orca/blob/c23b4d4d9cfe2ebfce5be2121599b9aa9e4e999d/src/main/runtime/rpc/methods/orchestration/messaging/bot-request-chain.ts#L18-L39)从实际唤起本轮的记录推导根请求与深度，[Worker 续派](https://github.com/stablyai/orca/blob/c23b4d4d9cfe2ebfce5be2121599b9aa9e4e999d/src/main/runtime/rpc/methods/orchestration/worker/follow-up/worker-follow-up-admission.ts#L68-L97)另行检查调用者、范围和层级。

Timo 已有[依赖调度与交付校验](https://github.com/chiga0/timo/blob/301fd5f186acbbdbd0cc3415c7127565ce2399c7/src/service/task-coordinator.ts#L583-L709)。本次[会审预设](../src/service/review-preset.ts)把一次争议限定在六次计划运行内，共享尝试预算。甲乙独立提案，各自只读对方方案做交叉审查，甲依据两案和审查意见修订，裁决代理读取全部五份材料给出结论。每份上游报告最多传入 6000 个字符并标注截断，[详情页数据](https://github.com/chiga0/timo/blob/301fd5f186acbbdbd0cc3415c7127565ce2399c7/src/service/task-queries.ts#L36-L52)保留各步报告。

**取舍。** 一轮互审能暴露分歧，无法证明方案最优。同一执行器的独立运行也可能共享偏见。默认允许单代理分角色，可指定不同执行器。重大分歧由裁决列明，缺少必要决定时复用[父任务提问与答复](https://github.com/chiga0/timo/blob/301fd5f186acbbdbd0cc3415c7127565ce2399c7/src/service/task-service.ts#L661-L719)。暂不开放任意互派或“直到一致”的循环。涉及写代码时仍走独立的交付与集成验收。

## 2. “继续”应当找谁

Orca [区分运行中纠偏与新派工](https://github.com/stablyai/orca/blob/c23b4d4d9cfe2ebfce5be2121599b9aa9e4e999d/src/main/runtime/rpc/methods/orchestration/messaging/worker-follow-up.ts#L37-L74)，再[检查工作区和会话归属](https://github.com/stablyai/orca/blob/c23b4d4d9cfe2ebfce5be2121599b9aa9e4e999d/src/main/runtime/rpc/methods/orchestration/worker/follow-up/worker-follow-up-choice.ts#L66-L151)。工作区已移除会拒绝续派，符合条件时复用打开的会话、重开保存的会话或重新开始。Multica 的 [GetLastTaskSession](https://github.com/multica-ai/multica/blob/9a9818ff7fdfce7f1b1db268d014099d7aead126/server/pkg/db/queries/agent.sql#L1378-L1435)先取同一代理与 Issue 下每个会话的最新终态，再过滤已退役或不可恢复的历史，防止旧成功记录掩盖最近的失败。

Timo 将运行中纠偏、执行器断线恢复和用户发起的新工作分开。[续办入口](../src/service/chat-routing.ts)只接受本会话唯一匹配、已完成且未归档的任务。`/续办` [新建只读分析](../src/service/chat-runner.ts)时带入有限的标题、最多 2800 字符的摘要及仓库提交号。旧报告按待核实材料处理，不能继承授权。若用户只问进度，读取状态即可。无需在个人助理中维护终端、标签页和进程之间的归属关系。

## 3. 路由要分清工作类型和回报位置

Multica [唤醒会话](https://github.com/multica-ai/multica/blob/9a9818ff7fdfce7f1b1db268d014099d7aead126/server/internal/service/chat_wakeup_dispatch.go#L29-L111)时锁定并检查原会话及代理，来源任务存在渠道投递记录时复制该记录。Orca [拒绝向已结束的 Dispatch 邮箱投递](https://github.com/stablyai/orca/blob/c23b4d4d9cfe2ebfce5be2121599b9aa9e4e999d/src/main/runtime/rpc/methods/orchestration/messaging/recipient-routing.ts#L30-L59)，并提示可用的后续操作。

Timo 的[主对话](../src/service/chat-runner.ts)保留普通问答和语义委派。在自动模式下，明确的 `/后台`、`/会审`、`/续办` 可直接选择只读路径，`/交付` 指向一个已登记的 Git 工作区。自然语言委派经[总助理工具](../src/gateway/chief-tools.ts)执行。`continueFrom` 只补充旧资料，工作类型仍需独立选择，明确的代码写入需求走 `repo_delivery`。路由与回报应分别验收。用户从甲会话切到乙会话，甲的结果仍归甲。原会话不存在时不可落到默认会话。增加渠道前先验证这两条，避免引入独立消息网络。

## 4. 技能按需加载，交互只暴露必要决定

Multica [识别成员选择的技能](https://github.com/multica-ai/multica/blob/9a9818ff7fdfce7f1b1db268d014099d7aead126/server/internal/daemon/chat_skills.go#L85-L126)时核对作者，过滤引用与代码中的链接。Orca 的[编排技能入口](https://github.com/stablyai/orca/blob/c23b4d4d9cfe2ebfce5be2121599b9aa9e4e999d/skills/orchestration/SKILL.md#L20-L56)让当前 CLI 提供版本匹配的用法。[工作面板](https://github.com/stablyai/orca/blob/c23b4d4d9cfe2ebfce5be2121599b9aa9e4e999d/src/main/runtime/orchestration/dock/worker-dock-acknowledgment.ts#L22-L46)还将失败确认绑定到具体派工的那一次结算。

Timo 在[派发时重新核对技能](../src/service/runner-prompts.ts)的启用状态、目标、仓库和文件路径。建议进一步记录技能选择来自用户还是助理，避免把上游报告里举例的命令当作用户选择。交互保留单卡进度和按需展开的步骤证据。后续如支持批量确认失败，应只确认用户看到的那次失败，避免遮蔽新一轮异常。

## 5. 离线与重启先辨别是否已经执行

Multica 在领取响应可能丢失后，由[守护进程](https://github.com/multica-ai/multica/blob/9a9818ff7fdfce7f1b1db268d014099d7aead126/server/internal/daemon/claim_recovery.go#L3-L19)上报仍持有的任务，[服务端](https://github.com/multica-ai/multica/blob/9a9818ff7fdfce7f1b1db268d014099d7aead126/server/internal/service/task.go#L4791-L4823)据此找回已派发但尚未启动的工作。Orca [重启补跑](https://github.com/stablyai/orca/blob/c23b4d4d9cfe2ebfce5be2121599b9aa9e4e999d/src/main/automations/dispatch/automation-restart-catch-up.ts#L13-L78)只挑选启用计划中最新且仍待领取的调度记录，并检查宽限期。已进入派发阶段的记录可能已到达代理，不能盲目重放。

Timo 已有[事件、状态和待发作业同事务提交](https://github.com/chiga0/timo/blob/301fd5f186acbbdbd0cc3415c7127565ce2399c7/src/events/writer.ts#L22-L78)、[租约回收](https://github.com/chiga0/timo/blob/301fd5f186acbbdbd0cc3415c7127565ce2399c7/src/events/outbox.ts#L110-L147)、[执行代次校验](https://github.com/chiga0/timo/blob/301fd5f186acbbdbd0cc3415c7127565ce2399c7/src/service/task-service.ts#L614-L638)与[错过日程策略](https://github.com/chiga0/timo/blob/301fd5f186acbbdbd0cc3415c7127565ce2399c7/src/always-on/timers.ts#L482-L515)。租约过期只能说明持有者未续租，无法证明外部操作没发生。优先验证领取后断线、停止后旧结果迟到、外部操作成功但回执丢失这三种故障。最后一种应先查证，无法确认时交给用户。

**部署边界。** 仅本机运行时，关机期间无法按时发起新工作。需要准点跟进时，在常在线主机运行调度与通知，保留本机限定任务的等待状态。先验证重复触发、断连与恢复，再考虑多主机调度。个人场景暂不引入多租户队列、终端联邦或第二套代理运行循环。

## 6. 从打开首页到收到结果

第三轮会审的六份独立输出均在用户要求的 100 字内。最终建议默认会话、任务按需切换。这个判断主要依据用户已明确提出的信息过载问题，以及下列三轮检查。没有真实用户群的对照实验，不能据此声称任务发现率已经提高。

| 审计视角 | 观察与取舍 | 已采用的方案与检查 |
| --- | --- | --- |
| 首次打开 | 常驻两个历史列表容易把话题和任务当成同一种对象。完全藏起执行状态也会让用户反复问进度。 | 固定待处理，默认列会话。任务入口有进行中计数，原消息旁有实时卡，未读跨会话可见。切换列表不切换对话。 |
| 下达请求 | 无需认识四种 CLI。原网页默认走语义判断，选择代理本身不等于派单。长期工作依赖专业资料和明确验收。 | 保留自然语言，增加能预知结果的快捷方式。选择会审可看到六步提示，交付只能指定已登记 Git 工作区。技能试用先恢复草稿，禁止自动发送。 |
| 离开后返回 | 过程堆叠、长 Markdown 摘要、原始状态码会挤掉实际内容。反过来，省略失败与证据容易造成误收。 | 首页只显示一条未读标题和总数。完成卡内读结论，详情检查角色、报告、审批和验收。点击接着分析时预选原代理，旧工作保留。 |
| 操作和视觉 | 紧凑黑白界面需要层级、焦点和足够的触达面积。窄屏和暗色需单独检查。 | 标题与正文分级、弱边框、键盘焦点、宽屏居中输入。手机折叠侧栏，快捷键排两列，保留结果入口与停止操作。检查 390px 窗口无横向溢出。 |

### 可借鉴的交互与适用边界

- [Codex 应用](https://openai.com/index/introducing-the-codex-app/)让人能切换独立工作线程、审阅改动，还能复用技能。[长任务实践](https://developers.openai.com/blog/run-long-horizon-tasks-with-codex)强调把状态和可核对结果留在外部。Timo 保留对话、工作树、提交和独立验收的关联。最终报告不替代行为测试。
- [Qwen Code WebShell](https://github.com/QwenLM/qwen-code/blob/5d9c367ca8475ed5303bf1f4627667f6cc7b2d8d/packages/web-shell/client/components/ComposerTaskChips.tsx)会在输入区附近呈现任务入口。[斜杠补全](https://github.com/QwenLM/qwen-code/blob/5d9c367ca8475ed5303bf1f4627667f6cc7b2d8d/packages/web-shell/client/completions/slashCompletion.ts)让熟练用户快速选动作。Timo 只在输入时解释当前工作方式。常驻入口限制在主导航、待处理、会话与任务切换。
- [Linear Inbox](https://linear.app/docs/inbox)体现了阅读和清理通知的独立价值。对个人助理，完成结果可以稍后看，必须拍板的决定应随时可达。两者数量不能互相替代。
- [Multica 的代理与小队](https://multica.ai/docs/agents)适合多成员分责，[Orca 的编排接口](https://github.com/stablyai/orca/blob/c23b4d4d9cfe2ebfce5be2121599b9aa9e4e999d/skill-guides/orchestration.md)适合跨会话派工。Timo 目前只需一个可选会审配置和一张总卡。队长、审批、记忆、重试预算和最终验收都沿用现有对象。避免在用户界面再维护组织结构、聊天频道和另一套运行状态。

### 下一步判断标准

优先收集用户授权的合成验收案例。例如十条真实风格的任务请求、十条进度咨询和十条只讨论可行性的消息。分别记录遗漏派单、误派单、未验收宣称完成、切换会话后找不到结果的次数。当前的实机样本能说明流程可运行，无法估算长期成功率。低置信度续办先确认原任务，避免跨会话自动合并。先把普通技能用好，再基于实际需求考虑依赖诊断或更多技能来源。
