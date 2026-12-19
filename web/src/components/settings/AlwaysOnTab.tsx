import { useEffect, useState } from "react";
import type {
  AlwaysOnEvalReport,
  Api,
  ChannelTestResult,
  TimerRecord,
  TimoUserSettings,
  WebhookFormat,
} from "../../api.js";

const DEFAULT_NOTIFICATIONS = {
  proactiveEnabled: true,
  quietHoursEnabled: false,
  quietHoursStart: "22:00",
  quietHoursEnd: "08:00",
  digestIntervalMinutes: 60,
};

// Each section can finish or retry independently. Ignore superseded responses
// when a mutation triggers another read or the user leaves this settings page.
function useSection<T>(api: Api, label: string, read: (api: Api) => Promise<T>) {
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<T>();
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const refresh = () => {
    setStatus("loading");
    setRevision(value => value + 1);
  };
  useEffect(() => {
    let active = true;
    read(api).then(result => {
      if (!active) return;
      setData(result);
      setStatus("ready");
    }).catch(() => {
      if (active) setStatus("error");
    });
    return () => { active = false; };
  }, [api, read, revision]);
  const feedback = status === "loading" ? (
    <div className="muted small" role="status">正在加载{label}…</div>
  ) : status === "error" ? (
    <div className="row" role="alert" style={{ gap: 8 }}>
      <span>{label}加载失败。</span>
      <button type="button" className="btn btn-sm" onClick={refresh} aria-label={`重试加载${label}`}>重试</button>
    </div>
  ) : null;
  return { data, feedback, refresh };
}

async function readPreferences(api: Api) {
  const { entries } = await api.listMemory();
  const instructions = entries.some(entry => entry.memoryKey === "instructions")
    ? (await api.readMemory("instructions")).content : "";
  return { entries, instructions };
}
const readTimers = (api: Api) => api.listTimers(true);
const readOutbox = (api: Api) => api.listOutbox();
const readDeliveries = (api: Api) => api.listNotificationDeliveries(20);

export function AlwaysOnTab(props: {
  api: Api;
  draft: TimoUserSettings;
  setDraft: React.Dispatch<React.SetStateAction<TimoUserSettings>>;
  saving: boolean;
  onPersist: (next: TimoUserSettings, msg?: string) => Promise<boolean>;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
  formatError: (err: unknown) => string;
}): React.JSX.Element {
  const { api, draft, setDraft, saving } = props;
  const preferences = useSection(api, "偏好", readPreferences);
  const schedules = useSection(api, "自动跟进列表", readTimers);
  const outbox = useSection(api, "待发消息", readOutbox);
  const receipts = useSection(api, "外发回执", readDeliveries);
  const [editedInstructions, setEditedInstructions] = useState<string | null>(null);
  const instructionsText = editedInstructions ?? preferences.data?.instructions ?? "";
  const memoryEntries = preferences.data?.entries ?? [];
  const timers = schedules.data?.timers ?? [];
  const deliveries = receipts.data?.deliveries ?? [];
  const [evalReport, setEvalReport] = useState<AlwaysOnEvalReport | null>(null);
  const [channelTestResults, setChannelTestResults] = useState<ChannelTestResult[] | null>(null);
  const [newTimerKind, setNewTimerKind] = useState<"followup" | "schedule">("schedule");
  const [missedStrategy, setMissedStrategy] = useState<TimerRecord["missedRunPolicy"]["strategy"]>("always");
  const [graceMinutes, setGraceMinutes] = useState("180");
  const [action, setAction] = useState<"reminder" | "assistant">("reminder");
  const [newTimerName, setNewTimerName] = useState("");
  const [newTimerPrompt, setNewTimerPrompt] = useState("");
  const [newTimerSpec, setNewTimerSpec] = useState("0 9 * * 1-5");
  const [schedulePreset, setSchedulePreset] = useState("weekdays");
  const [scheduleTime, setScheduleTime] = useState("09:00");
  const [scheduleDay, setScheduleDay] = useState("1");
  const [alwaysOnBusy, setAlwaysOnBusy] = useState(false);

  const patchNotifications = (patch: Partial<NonNullable<TimoUserSettings["notifications"]>>) => {
    setDraft((d) => ({
      ...d,
      notifications: {
        ...DEFAULT_NOTIFICATIONS,
        ...d.notifications,
        ...patch,
      },
    }));
  };

  const runAlwaysOnAction = async (fn: () => Promise<void>) => {
    setAlwaysOnBusy(true);
    props.onError(null);
    try {
      await fn();
    } catch (err) {
      props.onError(props.formatError(err));
    } finally {
      setAlwaysOnBusy(false);
    }
  };

  return (
    <>
      <header className="settings-head">
        <h2>偏好与自动跟进</h2>
        <p className="muted">
          告诉 Timo 你的偏好，安排稍后或定期跟进。有结果时汇报，遇到需要你决定的事情再提醒。定期跟进需要本机服务保持运行，休眠期间不会执行。
        </p>
      </header>

      <section className="card">
        <header className="card-head row" style={{ justifyContent: "space-between", alignItems: "center" }}>
          <span>我的偏好</span>
          <div className="row" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn"
              disabled={alwaysOnBusy}
              onClick={() =>
                void runAlwaysOnAction(async () => {
                  const report = await api.runMemoryDream();
                  props.onNotice(report.summary);
                  preferences.refresh();
                })
              }
            >
              整理已保存的偏好
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={alwaysOnBusy || !preferences.data}
              onClick={() =>
                void runAlwaysOnAction(async () => {
                  await api.saveMemory("instructions", {
                    category: "instructions",
                    title: "用户行为准则",
                    content: instructionsText,
                  });
                  props.onNotice("行为准则记忆已保存。");
                  preferences.refresh();
                })
              }
            >
              保存准则
            </button>
          </div>
        </header>
        <div className="card-body stack">
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>
            保存的偏好会用于后续对话和自动跟进。工作任务不能通过受管工具修改这些偏好。
          </p>
          {preferences.feedback}
          <textarea
            className="textarea"
            rows={4}
            placeholder="例如：汇报代码变更时不要贴大段 Diff，直接给结论与检查结果..."
            value={instructionsText}
            onChange={(e) => setEditedInstructions(e.target.value)}
          />
          {memoryEntries.length > 0 && (
            <div className="stack" style={{ gap: 6 }}>
              <span className="field-label">已记住的笔记（共 {memoryEntries.length} 项）</span>
              {memoryEntries.slice(0, 20).map((entry) => (
                <div key={entry.memoryKey} className="card-box row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ minWidth: 0 }}>
                    <div>
                      <span>{entry.title}</span>
                    </div>
                    {entry.summary && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        {entry.summary}
                      </div>
                    )}
                  </div>
                  {entry.memoryKey !== "instructions" && (
                    <button
                      type="button"
                      className="btn"
                      disabled={alwaysOnBusy}
                      onClick={() =>
                        void runAlwaysOnAction(async () => {
                          await api.deleteMemory(entry.memoryKey);
                          preferences.refresh();
                        })
                      }
                    >
                      删除
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      <section className="card">
        <header className="card-head">自动跟进</header>
        <div className="card-body stack">
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>
            时间按运行服务的电脑时区计算，结果发送到主对话。也可以直接告诉 Timo 何时提醒你或需要定时完成什么。
          </p>
          {draft.notifications?.proactiveEnabled === false && (
            <p role="status">后台主动唤醒已关闭。请在下方启用并保存，否则定时跟进不会执行。</p>
          )}
          <div className="form-grid2">
            <label className="stack" style={{ gap: 4 }}>
              <span className="field-label">到时做什么</span>
              <select className="input" value={action} onChange={e => setAction(e.target.value === "assistant" ? "assistant" : "reminder")}>
                <option value="reminder">文字提醒（不调用模型）</option>
                <option value="assistant">定时交办（调用助理）</option>
              </select>
            </label>
            <label className="stack" style={{ gap: 4 }}>
              <span className="field-label">类型</span>
              <select
                className="input"
                value={newTimerKind}
                onChange={(e) => {
                  const nextKind = e.target.value === "followup" ? "followup" : "schedule";
                  setNewTimerKind(nextKind);
                  setNewTimerSpec(nextKind === "schedule" ? "0 9 * * 1-5" : "60");
                }}
              >
                <option value="schedule">定期跟进</option>
                <option value="followup">稍后跟进一次</option>
              </select>
            </label>
            <div className="stack" style={{ gap: 4 }}>
              <span className="field-label">跟进事项</span>
              <input
                className="input"
                placeholder="可选，留空取内容前 30 字"
                value={newTimerName}
                onChange={(e) => setNewTimerName(e.target.value)}
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              {newTimerKind === "schedule" && (
                <>
                  <label className="field-label" htmlFor="followup-frequency">
                    频率
                  </label>
                  <select id="followup-frequency" className="input" value={schedulePreset} onChange={(e) => setSchedulePreset(e.target.value)}>
                    <option value="daily">每天</option>
                    <option value="weekdays">周一至周五</option>
                    <option value="weekly">每周</option>
                    <option value="advanced">自定义（高级）</option>
                  </select>
                  {schedulePreset !== "advanced" && (
                    <label>
                      时间
                      <input className="input" aria-label="跟进时间" type="time" value={scheduleTime} onChange={(e) => setScheduleTime(e.target.value)} />
                    </label>
                  )}
                  {schedulePreset === "weekly" && (
                    <label>
                      星期
                      <select className="input" value={scheduleDay} onChange={(e) => setScheduleDay(e.target.value)}>
                        {["日", "一", "二", "三", "四", "五", "六"].map((day, index) => (
                          <option key={day} value={index}>
                            星期{day}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </>
              )}
              {(newTimerKind === "followup" || schedulePreset === "advanced") && (
                <>
                  <span className="field-label">{newTimerKind === "schedule" ? "Cron 表达式" : "多少分钟后跟进"}</span>
                  <input
                    className="input"
                    placeholder={newTimerKind === "schedule" ? "0 9 * * 1-5" : "60"}
                    value={newTimerSpec}
                    onChange={(e) => setNewTimerSpec(e.target.value)}
                  />
                </>
              )}
            </div>
            <label className="stack" style={{ gap: 4 }}>
              <span className="field-label">{action === "reminder" ? "提醒内容" : "交办内容"}</span>
              <textarea
                className="textarea"
                rows={3}
                placeholder={action === "reminder" ? "填写到时直接发送的文字" : "写明希望助理完成的工作、可用资料和汇报条件"}
                value={newTimerPrompt}
                onChange={(e) => setNewTimerPrompt(e.target.value)}
              />
            </label>
            <label className="stack" style={{ gap: 4 }}>
              <span className="field-label">电脑休眠或服务离线时错过跟进</span>
              <select className="input" value={missedStrategy} onChange={(e) => setMissedStrategy(e.target.value as typeof missedStrategy)}>
                <option value="always">恢复后补一次</option>
                <option value="latest">在指定时间内补一次</option>
                <option value="skip">延迟超过 1 分钟就跳过</option>
              </select>
            </label>
            {missedStrategy === "latest" && (
              <label className="stack" style={{ gap: 4 }}>
                <span className="field-label">距最近一次计划最多延迟（分钟）</span>
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={525600}
                  value={graceMinutes}
                  onChange={(e) => setGraceMinutes(e.target.value)}
                />
              </label>
            )}
          </div>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={alwaysOnBusy}
              onClick={() =>
                void runAlwaysOnAction(async () => {
                  const prompt = newTimerPrompt.trim();
                  if (!prompt) {
                    props.onError(action === "reminder" ? "请填写提醒内容。" : "请填写交办内容。");
                    return;
                  }
                  const name = newTimerName.trim() || Array.from(prompt).slice(0, 30).join("");
                  const grace = Number(graceMinutes);
                  if (missedStrategy === "latest" && (!Number.isInteger(grace) || grace < 1 || grace > 525600)) {
                    props.onError("最大延迟应为 1 至 525600 之间的整数分钟。");
                    return;
                  }
                  const missedRunPolicy = { strategy: missedStrategy, graceMinutes: missedStrategy === "latest" ? grace : undefined };
                  if (newTimerKind === "schedule") {
                    const [hour, minute] = scheduleTime.split(":").map(Number);
                    if (
                      schedulePreset !== "advanced" &&
                      (!Number.isInteger(hour) || !Number.isInteger(minute) || hour! < 0 || hour! > 23 || minute! < 0 || minute! > 59)
                    ) {
                      props.onError("请选择有效的跟进时间。");
                      return;
                    }
                    await api.createTimer({
                      missedRunPolicy,
                      kind: "schedule",
                      action, name, prompt,
                      cronExpr:
                        schedulePreset === "advanced"
                          ? newTimerSpec.trim()
                          : `${minute} ${hour} * * ${schedulePreset === "daily" ? "*" : schedulePreset === "weekly" ? scheduleDay : "1-5"}`,
                    });
                  } else {
                    const mins = Number(newTimerSpec);
                    if (!Number.isFinite(mins) || mins <= 0) {
                      props.onError("一次跟进延迟分钟数必须大于 0。");
                      return;
                    }
                    await api.createTimer({
                      missedRunPolicy,
                      kind: "followup",
                      action, name, prompt,
                      delayMs: Math.round(mins * 60_000),
                    });
                  }
                  setNewTimerName("");
                  setNewTimerPrompt("");
                  props.onNotice("自动跟进已安排。");
                  schedules.refresh();
                })
              }
            >
              安排跟进
            </button>
          </div>

          {schedules.feedback ?? (timers.length === 0 ? (
            <div className="muted" style={{ fontSize: 12 }}>
              尚未安排自动跟进。
            </div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {timers.map((t) => (
                <div key={t.timerId} className="card-box row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ minWidth: 0 }}>
                    <div>
                      <strong>{t.name}</strong>{" "}
                      <span className="mono muted" style={{ fontSize: 12 }}>
                        {t.status === "active" ? (t.enabled ? "已安排" : "已暂停") : t.status === "cancelled" ? "已取消" : "已结束"}
                      </span>
                    </div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      {t.prompt}
                    </div>
                    <div className="muted small">
                      {t.legacyPaused ? "旧版专属计划已停用。请按原时间和内容重新创建文字提醒或定时交办。" :
                        t.action === "reminder" ? "文字提醒" : "定时交办"}
                    </div>
                    {t.status === "active" && t.enabled && (
                      <div className="muted small">下次跟进：{new Date(t.nextRunAt).toLocaleString()}</div>
                    )}
                    {t.lastSkippedAt && (!t.lastRunAt || t.lastSkippedAt > t.lastRunAt) && (
                      <div className="muted small">已跳过过期跟进（{new Date(t.lastSkippedAt).toLocaleString()}）</div>
                    )}
                    <details className="small muted">
                      <summary>计划详情</summary>
                      {t.cronExpr ?? (t.intervalMs ? `每 ${t.intervalMs / 60_000} 分钟` : "仅跟进一次")} ·{" "}
                      {t.missedRunPolicy.strategy === "skip"
                        ? "延迟超过 1 分钟就跳过"
                        : t.missedRunPolicy.strategy === "latest"
                          ? `延迟 ${t.missedRunPolicy.graceMinutes} 分钟内补一次`
                          : "恢复后补一次"}
                    </details>
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    {t.status === "active" && (
                      <>
                        <button
                          type="button"
                          className="btn"
                          disabled={alwaysOnBusy || t.legacyPaused}
                          onClick={() =>
                            void runAlwaysOnAction(async () => {
                              await api.updateTimer(t.timerId, { enabled: !t.enabled });
                              schedules.refresh();
                            })
                          }
                        >
                          {t.enabled ? "暂停" : "启用"}
                        </button>
                        <button
                          type="button"
                          className="btn"
                          disabled={alwaysOnBusy || t.legacyPaused}
                          onClick={() =>
                            void runAlwaysOnAction(async () => {
                              await api.triggerTimer(t.timerId);
                              props.onNotice(`已手动触发 ${t.name}`);
                              outbox.refresh();
                              receipts.refresh();
                              schedules.refresh();
                            })
                          }
                        >
                          立即触发
                        </button>
                        <button
                          type="button"
                          className="btn"
                          disabled={alwaysOnBusy}
                          onClick={() =>
                            void runAlwaysOnAction(async () => {
                              await api.cancelTimer(t.timerId);
                              schedules.refresh();
                            })
                          }
                        >
                          取消
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="btn"
                      disabled={alwaysOnBusy}
                      onClick={() =>
                        void runAlwaysOnAction(async () => {
                          await api.deleteTimer(t.timerId);
                          schedules.refresh();
                        })
                      }
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ))}
        </div>
      </section>

      <section className="card">
        <header className="card-head row" style={{ justifyContent: "space-between", alignItems: "center" }}>
          <span>通知与免打扰</span>
          <details>
            <summary className="small muted">高级诊断</summary>
            {outbox.feedback}
            <div className="row" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn"
                disabled={alwaysOnBusy}
                onClick={() =>
                  void runAlwaysOnAction(async () => {
                    const rep = await api.runAlwaysOnEvals();
                    setEvalReport(rep);
                  })
                }
              >
                运行 Always-On 评测
              </button>
              <button
                type="button"
                className="btn"
                disabled={alwaysOnBusy}
                onClick={() =>
                  void runAlwaysOnAction(async () => {
                    const res = await api.flushOutbox();
                    props.onNotice(`已投递 ${res.delivered} 条 Outbox 消息（合并摘要 ${res.coalescedDigests} 组）。`);
                    outbox.refresh();
                    receipts.refresh();
                  })
                }
              >
                立即投递{outbox.data && ` (${outbox.data.messages.filter(m => m.status === "pending" || m.status === "deferred_quiet").length})`}
              </button>
            </div>
          </details>
        </header>
        <div className="card-body stack">
          <div className="row" style={{ gap: 18, flexWrap: "wrap" }}>
            <label className="row" style={{ gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={draft.notifications?.proactiveEnabled !== false}
                onChange={(e) => patchNotifications({ proactiveEnabled: e.target.checked })}
              />
              <span>启用后台主动唤醒</span>
            </label>
            <label className="row" style={{ gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={draft.notifications?.quietHoursEnabled === true}
                onChange={(e) => patchNotifications({ quietHoursEnabled: e.target.checked })}
              />
              <span>启用免打扰时段（仅紧急告警穿透）</span>
            </label>
            <label className="row" style={{ gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={draft.notifications?.desktopEnabled === true}
                onChange={(e) => patchNotifications({ desktopEnabled: e.target.checked })}
              />
              <span>系统桌面通知（macOS 本地弹窗）</span>
            </label>
          </div>
          <div className="form-grid2">
            <div className="stack" style={{ gap: 4 }}>
              <span className="field-label">免打扰开始（HH:MM）</span>
              <input
                className="input"
                placeholder="22:00"
                value={draft.notifications?.quietHoursStart ?? "22:00"}
                onChange={(e) => patchNotifications({ quietHoursStart: e.target.value })}
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <span className="field-label">免打扰结束（HH:MM）</span>
              <input
                className="input"
                placeholder="08:00"
                value={draft.notifications?.quietHoursEnd ?? "08:00"}
                onChange={(e) => patchNotifications({ quietHoursEnd: e.target.value })}
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <span className="field-label">低优摘要合并间隔（分钟，0 为即时）</span>
              <input
                className="input"
                type="number"
                min={0}
                max={1440}
                value={draft.notifications?.digestIntervalMinutes ?? 60}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  patchNotifications({ digestIntervalMinutes: Number.isFinite(val) ? Math.max(0, Math.min(1440, Math.floor(val))) : 60 });
                }}
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <span className="field-label">外部事件签名密钥（可选）</span>
              <input
                className="input mono"
                placeholder="例如 WEBHOOK_SECRET"
                value={draft.notifications?.webhookSecretKey ?? ""}
                onChange={(e) => patchNotifications({ webhookSecretKey: e.target.value.trim() || undefined })}
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <span className="field-label">外部通知 Webhook URL（可选）</span>
              <input
                className="input mono"
                placeholder="https://example.com/webhook"
                value={draft.notifications?.webhookUrl ?? ""}
                onChange={(e) => patchNotifications({ webhookUrl: e.target.value.trim() || undefined })}
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <span className="field-label">Webhook 消息格式</span>
              <select
                className="input"
                value={draft.notifications?.webhookFormat ?? "generic"}
                onChange={(e) => patchNotifications({ webhookFormat: e.target.value as WebhookFormat })}
              >
                <option value="generic">通用 JSON</option>
                <option value="feishu">飞书机器人</option>
                <option value="dingtalk">钉钉机器人</option>
                <option value="slack">Slack</option>
              </select>
            </div>
            <div className="stack" style={{ gap: 4, gridColumn: "1 / -1" }}>
              <span className="field-label">Timo 控制台访问地址（可选，仅作只读跳转链接，绝不带审批 Token）</span>
              <input
                className="input mono"
                placeholder="https://timo.example.com"
                value={draft.notifications?.timoPublicUrl ?? ""}
                onChange={(e) => patchNotifications({ timoPublicUrl: e.target.value.trim() || undefined })}
              />
            </div>
          </div>
          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <button
              type="button"
              className="btn"
              disabled={saving || alwaysOnBusy}
              onClick={() =>
                void runAlwaysOnAction(async () => {
                  const res = await api.testNotifications();
                  setChannelTestResults(res.results);
                })
              }
            >
              发送测试通知
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving || alwaysOnBusy}
              onClick={() => void props.onPersist(draft, "免打扰与外发策略已保存。")}
            >
              保存策略
            </button>
          </div>
          {channelTestResults && (
            <div className="card-box stack" style={{ fontSize: 12, gap: 4 }}>
              {channelTestResults.map((ch) => (
                <div key={ch.id} className="row" style={{ gap: 8 }}>
                  <strong>{ch.name}</strong>
                  <span className={ch.ok ? "dot dot-success" : ch.enabled ? "dot dot-warning" : "dot"} />
                  <span className="muted">
                    {!ch.enabled ? "未启用" : ch.ok ? "测试发送成功" : `发送失败：${ch.error ?? "未知错误"}`}
                  </span>
                </div>
              ))}
            </div>
          )}
          {evalReport && (
            <div className="card-box" style={{ fontSize: 12 }}>
              <strong>
                评测结果：{evalReport.passed}/{evalReport.total} 通过
              </strong>{" "}
              <span className="muted">（{evalReport.durationMs}ms）</span>
            </div>
          )}
          <details className="small">
            <summary className="muted" style={{ cursor: "pointer" }}>
              最近外部通知回执{receipts.data && `（${deliveries.length}）`}
            </summary>
            <div className="stack" style={{ gap: 6, marginTop: 8 }}>
              {deliveries.some((d) => d.status === "failed") && (
                <div className="row" style={{ justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={alwaysOnBusy}
                    onClick={() =>
                      void runAlwaysOnAction(async () => {
                        const res = await api.retryNotificationDeliveries();
                        props.onNotice(`已重试 ${res.retried} 条失败通知（成功 ${res.succeeded}，失败 ${res.failed}）。`);
                        receipts.refresh();
                      })
                    }
                  >
                    重试失败通知
                  </button>
                </div>
              )}
              {receipts.feedback ?? (deliveries.length === 0 ? (
                <div className="muted">暂无外发回执记录。</div>
              ) : (
                deliveries.map((d) => (
                  <div key={d.deliveryId} className="card-box row" style={{ justifyContent: "space-between", gap: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <div>
                        <strong>{d.title}</strong>{" "}
                        <span className="badge-pill mono">{d.channelId}</span>
                      </div>
                      {d.lastError && <div style={{ color: "var(--warning)" }}>{d.lastError}</div>}
                    </div>
                    <span className="mono muted">
                      {d.status === "sent" ? "已送达" : d.status === "failed" ? `失败(${d.attempts})` : "发送中"}
                    </span>
                  </div>
                ))
              ))}
            </div>
          </details>
        </div>
      </section>
    </>
  );
}
