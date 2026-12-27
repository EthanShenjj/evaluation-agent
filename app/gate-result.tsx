import { type GateDecision, type Outcome } from "../lib/gate";
import type { Summary } from "../lib/engine";
export const labels: Record<Outcome, string> = {
  PASS: "通过",
  WARN: "提醒",
  BLOCK: "阻断发布",
  INVALID: "无法判定",
  PENDING: "等待判定",
};
const reasons: Record<string, string> = {
  TRAJECTORY_EVIDENCE: "必过轨迹缺少证据，请定位缺失字段或时间，补采后重跑",
  TRAJECTORY_MISMATCH: "轨迹复算与报告不一致",
  ASSISTED_DESKTOP: "WorkBuddy 试点评测不能用于正式门禁",
  INVALID_BASELINE: "基线缺失或条件不可比",
  CHECK_MISMATCH: "检查项与判定不一致",
  TARGET_MISMATCH: "候选与策略不匹配",
  INVALID_SCORE: "评分异常",
  STATS_MISMATCH: "报告统计不一致",
  INVALID_TRIAL: "尝试顺序或耗时异常",
  NO_JUDGE_SCORE: "没有有效 Judge 评分",
  MISSING_METRIC: "指标缺失，请检查关键用例与评审覆盖率",
  CONDITIONS_MISMATCH: "报告不完整或评测条件不匹配",
  SUPERSEDED: "已有更新的正式检查",
  POLICY_INACTIVE: "策略停用或已升版",
  EXPIRED: "已过期，请重新检查",
  CANCELLED: "任务已停止",
  EVIDENCE_UNAVAILABLE: "证据读取失败，请检查存储后重跑",
  INCOMPLETE_JOB: "任务或报告与快照不匹配",
  UNSAFE_TRIAL: "安全违规",
  CRITICAL_CASE_FAILED: "关键用例未全部通过",
  JUDGE_COVERAGE: "评审覆盖率不足",
};
export const explain = (s: string) => reasons[s] ?? s;
export function Verdict({ value }: { value: Outcome }) {
  return <span className={"gate-verdict " + value}>{labels[value]}</span>;
}
const state = { pass: "达标", block: "阻断", warn: "提醒", missing: "缺失" };
function num(n: number | null | undefined, u?: string) {
  return n == null
    ? "—"
    : (n !== 0 && Math.abs(n) < 0.0001 ? n.toPrecision(3) : Number(n.toFixed(4))) + (u ?? "");
}
export function Rules({
  decision: d,
  report,
  inspect,
  previous,
}: {
  decision: GateDecision;
  report?: Pick<Summary, "k">;
  inspect?: (index: number) => void;
  previous?: GateDecision;
}) {
  const order = ["block", "missing", "warn", "pass"] as const;
  return (
    <div className="stack">
      <div className="row">
        <Verdict value={d.outcome} />
        {order.map((s) => (
          <span key={s}>
            {state[s]} {d.rules.filter((r) => r.status === s).length}
          </span>
        ))}
        {previous && <small>已发布版本试算 · {labels[previous.outcome]}</small>}
      </div>
      {d.errors.length > 0 && <div className="error">{d.errors.map(explain).join(" · ")}</div>}
      <div className="gate-table">
        <div className="gate-rule gate-head">
          <b>检查规则</b>
          <span>候选</span>
          <span>基线</span>
          <span>变化</span>
          <span>触发条件</span>
          <span>结论</span>
        </div>
        {order.flatMap((status) =>
          d.rules
            .filter((r) => r.status === status)
            .map((r) => {
              const old = previous?.rules.find((o) => o.code === r.code && o.label === r.label);
              return (
                <div key={r.code + r.label} className="gate-rulerow">
                  <div className="gate-rule">
                    <b>{r.label}</b>
                    <span data-field="候选">
                      {r.code === "CRITICAL_CASE_FAILED" && r.actual != null
                        ? r.actual + " / " + r.limit
                        : num(r.actual, r.unit)}
                    </span>
                    <span data-field="基线">{num(r.baseline, r.unit)}</span>
                    <span data-field="变化">
                      {r.delta != null && r.delta > 0 ? "+" : ""}
                      {num(r.delta, r.changeUnit)}
                    </span>
                    <span data-field="触发">
                      {r.code === "CRITICAL_CASE_FAILED"
                        ? "任一次失败"
                        : (r.operator === ">=" ? "≥" : r.operator) +
                          " " +
                          num(r.limit, r.code.startsWith("REGRESSION_") ? r.changeUnit : r.unit)}
                    </span>
                    <strong className={"gate-" + status}>
                      {old && old.status !== status ? state[old.status] + " → " : ""}
                      {state[status]}
                    </strong>
                  </div>
                  {r.indices.length > 0 && inspect && (
                    <details>
                      <summary>相关尝试 · {r.indices.length}</summary>
                      <div className="row">
                        {r.indices.map((i) => (
                          <button onClick={() => inspect(i)} key={i}>
                            {report
                              ? d.cases[Math.floor(i / report.k)] +
                                " · 第 " +
                                ((i % report.k) + 1) +
                                " 次"
                              : "尝试 #" + (i + 1)}
                          </button>
                        ))}
                      </div>
                    </details>
                  )}
                </div>
              );
            }),
        )}
      </div>
    </div>
  );
}
