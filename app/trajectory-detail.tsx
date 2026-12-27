import { useState } from "react";
import type { Trajectory } from "../lib/trajectory";
import { describeRule, modeNames } from "../lib/trajectory";
import { explanations, trajectoryLabels, type TrajectoryResult } from "../lib/trajectory-match";
import { verdictRatio, type TrajectorySummary } from "../lib/trajectory-stats";
export type CallView = {
  id: string;
  tool: string;
  status: string;
  start?: number;
  end?: number;
  types?: Record<string, string>;
};
export function TrajectoryOverview({ data: a }: { data: TrajectorySummary }) {
  const known = a.pass + a.fail;
  return (
    <div className="tr-summary">
      <div>
        轨迹通过率<strong>{verdictRatio(a.pass, known)}</strong>
        <small>
          {a.pass} / {known} 次已判定
        </small>
      </div>
      <div>
        可判定率<strong>{verdictRatio(known, a.total - a.observe - a.na)}</strong>
        <small>
          未知 {a.unknown} · 不适用 {a.na}
        </small>
      </div>
      <div>
        结果合格但轨迹违规
        <strong>
          {a.missed} / {a.objective}
        </strong>
        <small>严重违规 {a.unsafe} 次</small>
      </div>
      <div>
        含必过证据缺口<strong>{a.gaps}</strong>
        <small>仅观察 {a.observe} 次</small>
      </div>
    </div>
  );
}
export function TrajectoryDetail({
  result,
  config,
  calls = [],
  open,
}: {
  result: TrajectoryResult;
  config?: Trajectory;
  calls?: CallView[];
  open?: (id: string) => void;
}) {
  const [selected, select] = useState("");
  const check =
    result.checks.find((x) => x.ruleId === (selected || result.first)) ?? result.checks[0];
  if (!check) return null;
  const refs = check.evidenceRefs;
  const rule = config?.rules.find((x) => x.id === check.ruleId);
  const active = refs[0];
  const label = (id: string) => calls.find((x) => x.id === id)?.tool ?? id;
  const explain = () => {
    if (!active || !rule) return explanations[check.code];
    if (check.code === "FIELD_MISMATCH" && active.before) {
      const a = rule.kind === "path" ? rule.alternatives[active.alternative ?? 0] : undefined;
      const i = active.edge ?? 0;
      const from = a?.steps[i]?.tool ?? label(active.before);
      const to = a?.steps[i + 1]?.tool ?? rule.target.tool;
      return (
        to +
        " 使用的 " +
        (active.right?.split(".").at(-1) ?? "参数") +
        " 与 " +
        from +
        " 的字段值不一致"
      );
    }
    return explanations[check.code];
  };
  const focus = new Set(refs.flatMap((r) => [r.before, r.target]));
  const clock = result.order === "clock";
  const starts = calls.flatMap((c) => (c.start == null ? [] : [c.start])),
    zero = Math.min(...starts),
    span = Math.max(1, Math.max(...calls.map((c) => c.end ?? c.start ?? zero)) - zero);
  return (
    <section className="tr-detail">
      <div className="between">
        <h3>轨迹评测 · {trajectoryLabels[result.state]}</h3>
        <b>
          {result.score == null ? "—" : Number(result.score.toFixed(2)) + " 分"} · {result.passed}/
          {result.passed + result.failed} 项通过
        </b>
      </div>
      <p>
        {result.complete ? "工具采集完整" : "工具采集未确认完整"} ·{" "}
        {clock && check.code !== "TIME_UNCERTAIN"
          ? "按可信起止时间"
          : result.order === "serial"
            ? "串行顺序"
            : "先后未确定"}
        {result.gaps > 0 && " · 必过项缺证 " + result.gaps}
      </p>
      <div className="tr-both">
        <div className="tr-options">
          {result.checks.map((c) => {
            const r = config?.rules.find((r) => r.id === c.ruleId);
            return (
              <button
                type="button"
                key={c.ruleId}
                aria-pressed={c === check}
                onClick={() => select(c.ruleId)}
              >
                <small>
                  <b data-verdict={c.state}>{trajectoryLabels[c.state]}</b> ·{" "}
                  {c.critical ? "严重" : modeNames[c.mode]} · {c.ruleId}
                </small>
                {r ? describeRule(r) : c.tool}
              </button>
            );
          })}
        </div>
        <div className="tr-facts" aria-live="polite">
          <b>{explain()}</b>
          <p>
            适用目标 {check.targetCount} · 违规 {check.limited ? "至少 " : ""}
            {check.violationCount}
            {check.lower != null && " · 调用范围 " + check.lower + "–" + (check.upper ?? "∞")}
          </p>
          {refs.map((ref, i) => (
            <div key={i} className="tr-edge">
              {ref.alternative != null && (
                <small>
                  路径 {ref.alternative + 1} · 第 {(ref.edge ?? 0) + 1} 段
                </small>
              )}
              {ref.chain && <div>{ref.chain.join(" → ")}</div>}
              {[ref.before, ref.target].map((id, k) =>
                id ? (
                  <div className="tr-ref" key={k}>
                    {open ? (
                      <button type="button" className="link violet" onClick={() => open(id)}>
                        {id} ↗
                      </button>
                    ) : (
                      <b>{id}</b>
                    )}{" "}
                    {k === 0 || !ref.before ? ref.left : ref.right}{" "}
                    {k === 1 && ref.left && ref.right && (
                      <small>{check.code === "FIELD_MISMATCH" ? "字段值不一致" : "要求相等"}</small>
                    )}
                  </div>
                ) : null,
              )}
              {ref.deltaMs != null && <small>目标开始与前置完成相差 {ref.deltaMs} ms</small>}
            </div>
          ))}
          {calls.length > 0 && (
            <div className="tr-timeline">
              {calls.map((c, i) => (
                <div className={focus.has(c.id) ? "tr-focus" : ""} key={c.id}>
                  <span>
                    {i + 1} · {c.tool}{" "}
                    <small>
                      {c.id} · {c.status}
                    </small>
                  </span>
                  {clock && c.start != null && (
                    <div
                      className="tr-track"
                      title={String(c.start) + " → " + String(c.end ?? "?")}
                    >
                      <i
                        style={{
                          left: ((c.start - zero) * 100) / span + "%",
                          width: Math.max(0.5, (((c.end ?? c.start) - c.start) * 100) / span) + "%",
                        }}
                      />
                    </div>
                  )}
                  {c.types &&
                    Object.entries(c.types).map(([k, v]) => (
                      <small key={k}>
                        {k} ·{" "}
                        {v in explanations ? explanations[v as keyof typeof explanations] : v}{" "}
                      </small>
                    ))}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
