import type { EfficiencyMetricsSnapshot, ExecutorDescriptor, PolicyRuleItem, PolicySnapshot } from "../../api.js";
import { AgentLogo, agentLabel } from "../AgentIcons.js";
import type { ThemePreference } from "../SettingsView.js";

const ACTION_LABEL: Record<string, string> = {
  read_worktree: "读取隔离工作树",
  write_worktree: "修改隔离工作树",
  run_local_tests: "运行本地单测",
  run_build: "运行本地构建",
  read_ci_status: "查看 CI 状态",
  read_logs: "查看日志",
  open_pull_request: "创建/更新 MR",
  read_repo: "读取代码仓库",
  deploy_prod: "生产发布",
  merge_main: "合并主干分支",
  write_prod: "写入生产数据",
  read_prod_sensitive_data: "读取生产敏感数据",
  read_prod_logs: "读取生产日志",
  delete_cloud_resource: "删除云资源",
  read_cross_repo: "跨仓越权读取",
  exceed_budget: "超出预算上限",
};

function formatPolicyRules(rules: PolicyRuleItem[]): string {
  if (rules.length === 0) return "无";
  return rules
    .map((rule) => {
      const label = ACTION_LABEL[rule.action] ?? rule.action;
      return rule.environment ? `${label}（${rule.environment}）` : label;
    })
    .join(" · ");
}

export function AppearanceTab(props: {
  theme: ThemePreference;
  onThemeChange: (theme: ThemePreference) => void;
  resultReminders: boolean;
  onResultRemindersChange: (enabled: boolean) => void;
}): React.JSX.Element {
  return (
    <>
      <header className="settings-head">
        <h2>外观（Appearance）</h2>
        <p className="muted">选择工作台的界面主题，偏好会自动保存在当前浏览器。</p>
      </header>

      <section className="card">
        <header className="card-head">界面主题</header>
        <div className="card-body stack">
          <div className="agent-grid-4" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
            {(
              [
                ["light", "浅色", "简洁明亮的极简白底"],
                ["dark", "深色", "低眩光深灰黑底"],
                ["system", "跟随系统", "自动匹配 macOS 外观"],
              ] as Array<[ThemePreference, string, string]>
            ).map(([value, title, desc]) => (
              <button
                key={value}
                type="button"
                className={props.theme === value ? "agent-option active" : "agent-option"}
                style={{ flexDirection: "column", alignItems: "flex-start", gap: 4, padding: "10px 12px" }}
                onClick={() => props.onThemeChange(value)}
              >
                <span>{title}</span>
                <span className="muted small" style={{ fontWeight: 400 }}>
                  {desc}
                </span>
              </button>
            ))}
          </div>
        </div>
      </section>
      <section className="card">
        <header className="card-head">结果提醒</header>
        <div className="card-body">
          <label className="row" style={{ gap: 8 }}>
            <input
              type="checkbox"
              checked={props.resultReminders}
              onChange={(event) => props.onResultRemindersChange(event.target.checked)}
            />
            在主对话显示未读结果
          </label>
        </div>
      </section>
    </>
  );
}

export function SystemTab(props: {
  policy: PolicySnapshot | null;
  executors: ExecutorDescriptor[];
  metrics: EfficiencyMetricsSnapshot | null;
}): React.JSX.Element {
  return (
    <>
      <header className="settings-head">
        <h2>安全与运行状态</h2>
        <p className="muted">操作权限护栏、本机可用代理及省心统计。</p>
      </header>

      <section className="card">
        <header className="card-head">
          <span>操作权限护栏</span>
          <span className="muted small">
            {props.policy?.source === "file" ? "来自 ~/.timo/policy.json" : "内置安全默认规则"}
          </span>
        </header>
        <div className="card-body stack small">
          {props.policy?.policy ? (
            <>
              <div className="card-box stack" style={{ gap: 6 }}>
                <div className="row">
                  <span className="dot dot-success" />
                  <strong>自动允许（{props.policy.policy.tier0.length} 项）</strong>
                  <span className="muted">本地隔离修改与测试，不打扰你</span>
                </div>
                <div className="muted">{formatPolicyRules(props.policy.policy.tier0)}</div>
              </div>
              <div className="card-box stack" style={{ gap: 6 }}>
                <div className="row">
                  <span className="dot dot-success" />
                  <strong>助理自动放行（{props.policy.policy.tier1.length} 项）</strong>
                  <span className="muted">常规开发权限由主助手自动签发并记审计</span>
                </div>
                <div className="muted">{formatPolicyRules(props.policy.policy.tier1)}</div>
              </div>
              <div className="card-box stack" style={{ gap: 6 }}>
                <div className="row">
                  <span className="dot dot-warning" />
                  <strong>高风险红线（需你确认，{props.policy.policy.tier2.length} 项）</strong>
                  <span className="muted">触及后立即暂停，等你点头才继续</span>
                </div>
                <div className="muted">{formatPolicyRules(props.policy.policy.tier2)}</div>
              </div>
              <div className="muted">
                未列出的未知操作：{props.policy.policy.denyUnknownAsTier2 ? "默认按红线拦截，询问你后再执行" : "直接拒绝"} ·
                单任务预算上限：{props.policy.policy.budget.maxRunMinutes} 分钟 / {props.policy.policy.budget.maxAttempts} 次尝试
              </div>
            </>
          ) : (
            <div className="card-box mono">{props.policy?.summary ?? "未加载（重启 timo serve 可查看完整规则明细）"}</div>
          )}
          {props.policy?.warning && <div style={{ color: "var(--warning)" }}>{props.policy.warning}</div>}
        </div>
      </section>

      <section className="card">
        <header className="card-head">已就绪本机代理</header>
        <div className="card-body stack small">
          {props.executors.length === 0 ? (
            <div className="muted">暂无代理信息</div>
          ) : (
            props.executors.map((exec) => (
              <div key={exec.id} className="row">
                <span className={exec.available ? "dot dot-success" : "dot dot-warning"} />
                <AgentLogo id={exec.id} size={14} />
                <span>{agentLabel(exec.id)}</span>
                <span className="muted small mono">{exec.id}</span>
                <span className="muted small" style={{ marginLeft: "auto" }}>
                  {exec.available ? "就绪" : exec.reason ?? "不可用"}
                </span>
              </div>
            ))
          )}
        </div>
      </section>

      {props.metrics && (
        <section className="card">
          <header className="card-head">省心统计</header>
          <div className="card-body">
            <dl className="kv">
              <dt>总任务数</dt>
              <dd className="mono">{props.metrics.totalTasks}</dd>
              <dt>验收通过率</dt>
              <dd className="mono">
                {props.metrics.verifiedDeliveryRate === null
                  ? "—"
                  : `${Math.round(props.metrics.verifiedDeliveryRate * 100)}% (${props.metrics.verifiedCompletedTasks}/${props.metrics.terminalTasks})`}
              </dd>
              <dt>静默放行 / 人工打断</dt>
              <dd className="mono">
                {props.metrics.totalSilentAutoGrants} / {props.metrics.totalHumanInterruptions}
              </dd>
              <dt>跨执行器交接</dt>
              <dd className="mono">{props.metrics.totalHandoffs}</dd>
              <dt>成本计量</dt>
              <dd className="mono">
                {props.metrics.costStatus === "measured" && props.metrics.costUsd !== null
                  ? `$${props.metrics.costUsd.toFixed(4)}`
                  : "未知（未计量）"}
              </dd>
            </dl>
          </div>
        </section>
      )}
    </>
  );
}
