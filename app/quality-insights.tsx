import { useState } from "react";
import {
  LineChart,
  Line,
  ResponsiveContainer,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from "recharts";
import { Bell, ClipboardCheck, ArrowLeft, ChevronRight } from "lucide-react";
import {
  ratio,
  hour,
  stateLabels,
  type QualityWindow,
  type QualityPolicyVersion,
  type Verdict,
} from "../lib/quality";
import { request, useRead } from "./requests";
import { qdate } from "./quality-detail";

type Version = QualityWindow & { version: string };
type Summary = {
  metrics: QualityWindow;
  versions: Version[];
  start: number;
  end: number;
  excluded: { reason: string; n: number }[];
};
type Trend = {
  rows: (QualityWindow & { bucket: number })[];
  lag: { p50: number | null; p95: number | null };
  reasons: { reason: string; n: number }[];
};
type Props = { space: string; v: QualityPolicyVersion; open: (id: string) => void };
type Alert = {
  id: string;
  trace_id?: string;
  kind: string;
  version: string;
  revision: number;
  ack?: string;
  opened: string;
  closed?: string;
  current_data: {
    start?: number;
    end?: number;
    counts?: QualityWindow;
    baseline?: QualityWindow;
    hits?: number;
    errors?: number;
    backlog?: number;
    exhausted?: number;
  };
  status: string;
  attempts: number;
};
const names: Record<string, string> = {
  critical: "严重业务违规",
  rate: "通过率下降",
  coverage: "可判定率不足",
  drift: "相对基线退化",
  negative: "差评率上升",
  business: "业务失败增加",
  service: "评审服务异常",
};
const delivery: Record<string, string> = {
  pending: "等待投递",
  failed: "投递失败",
  sent: "已送达",
  local: "仅站内",
  cancelled: "已停止",
};
const poll = () => 10000;
const pct = (a: number, b: number) => (b ? Math.round((10000 * a) / b) / 100 : null);
const lag = (v: number | null) => (v == null ? "—" : (v / 1000).toFixed(1) + " 秒");
const proportion = (n: number, d: number) => ratio(n, d) + " (" + n + "/" + d + ")";
export function Insights({
  space,
  v,
  open,
  base,
  days,
  summary,
  choose,
  inspect,
  review,
}: {
  base: string;
  days: number;
  summary: Summary;
  choose: (v: string) => void;
  inspect: (a: Alert) => void;
  review: () => void;
} & Props) {
  const trend = useRead<Trend>(space, "&view=qualityTrend" + base, poll);
  const alerts = useRead<{ rows: Alert[] }>(space, "&view=qualityAlerts&id=" + v.id, poll);
  const [expanded, expand] = useState(false),
    [error, fail] = useState("");
  const m = summary.metrics,
    step = days === 1 ? hour : 24 * hour;
  const data = trend.data;
  const first = Math.floor(summary.start / step) * step;
  const series = Array.from({ length: Math.ceil((summary.end - first) / step) }, (_, i) => {
    const at = first + i * step;
    const w = data?.rows.find((x) => x.bucket === at);
    return {
      time: qdate(at).slice(0, days === 1 ? 14 : 5),
      通过率: w ? pct(w.pass, w.pass + w.fail) : null,
      可判定率: w ? pct(w.pass + w.fail, w.random) : null,
    };
  });
  const known = m.pass + m.fail;
  const baseline = summary.versions.find((x) => x.version === v.config.alerts.baseline);
  const ready = (x: Version) =>
    x.pass + x.fail >= v.config.alerts.min &&
    x.random &&
    (x.pass + x.fail) * 100 >= v.config.alerts.coverage * x.random &&
    !x.pending;
  async function ack(a: Alert) {
    try {
      await request(space, "", { type: "ackQualityAlert", id: a.id, revision: a.revision });
      alerts.reload();
    } catch (e) {
      fail((e as Error).message);
    }
  }
  const rows = alerts.data?.rows ?? [];
  return (
    <>
      <div className="between">
        <div className="row">
          <button onClick={review}>
            <ClipboardCheck size={15} />
            人工复核
          </button>
          <button aria-expanded={expanded} onClick={() => expand(!expanded)}>
            <Bell size={15} />
            质量告警 · {rows.filter((x) => !x.closed).length}
          </button>
        </div>
        <small>
          范围　{v.config.platform} · {v.config.env || "环境未标注"} · 随机抽取 {v.config.rate}% ·{" "}
          {v.config.judge
            ? v.config.judge.mode === "must"
              ? "Judge 必过"
              : "Judge 观察"
            : "本地规则"}
        </small>
      </div>
      {alerts.status}
      {expanded && (
        <section className="panel padded stack">
          <h3>策略告警</h3>
          {error && <p className="error">{error}</p>}
          {!rows.length && <small>暂无告警。无流量或样本不足时不判定恢复。</small>}
          {rows.map((a) => {
            const w = a.current_data.counts;
            return (
              <div key={a.id} className="q-line stack">
                <div className="between">
                  <b>
                    {names[a.kind]} · {a.version || "未标注版本"}
                  </b>
                  <small>
                    {a.closed ? "已恢复" : a.ack ? "已确认，待恢复" : "待处理"} ·{" "}
                    {delivery[a.status] || "站内"} {a.attempts > 0 && " · " + a.attempts + " 次"}
                  </small>
                </div>
                <small>
                  {qdate(a.opened)} 触发　
                  {w
                    ? "窗口 " +
                      qdate(a.current_data.start!) +
                      " · 通过 " +
                      proportion(w.pass, w.pass + w.fail) +
                      " · 可判定 " +
                      proportion(w.pass + w.fail, w.random)
                    : a.trace_id
                      ? "严重命中 " + a.current_data.hits + " 项"
                      : "积压 " +
                        a.current_data.backlog +
                        " · 异常 " +
                        a.current_data.errors +
                        " · 超额 " +
                        a.current_data.exhausted}
                </small>
                {w && (
                  <details>
                    <summary>查看计数与基线</summary>
                    <pre>{JSON.stringify(a.current_data, null, 2)}</pre>
                  </details>
                )}
                <div className="row">
                  {a.trace_id ? (
                    <button onClick={() => open(a.trace_id!)}>查看违规证据</button>
                  ) : (
                    w && <button onClick={() => inspect(a)}>查看窗口样本</button>
                  )}
                  {!a.ack && !a.closed && <button onClick={() => ack(a)}>确认告警</button>}
                </div>
              </div>
            );
          })}
        </section>
      )}
      <div className="q-insights">
        <section className="panel padded stack">
          <div className="between">
            <h3>随机样本趋势</h3>
            <small>
              <span style={{ color: "var(--purple)" }}>● 通过率</span>　
              <span style={{ color: "#0a846d" }}>● 可判定率</span>
            </small>
          </div>
          {trend.status}
          {data && (
            <>
              {m.random ? (
                <div style={{ height: 164 }}>
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={series} margin={{ top: 10, right: 14, left: -14 }}>
                      <CartesianGrid vertical={false} stroke="#eef0f5" />
                      <XAxis
                        dataKey="time"
                        minTickGap={30}
                        fontSize={10}
                        stroke="#8a90a3"
                        tickLine={false}
                        axisLine={false}
                      />
                      <YAxis
                        domain={[0, 100]}
                        ticks={[0, 50, 100]}
                        unit="%"
                        fontSize={11}
                        tickLine={false}
                        axisLine={false}
                      />
                      <Tooltip />
                      <Line
                        type="linear"
                        stroke="var(--purple)"
                        dataKey="通过率"
                        dot={{ r: 4 }}
                        strokeWidth={2}
                        unit="%"
                        isAnimationActive={false}
                      />
                      <Line
                        type="linear"
                        stroke="#0b9e80"
                        dataKey="可判定率"
                        dot={{ r: 3 }}
                        strokeWidth={2}
                        unit="%"
                        isAnimationActive={false}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <small>暂无随机样本，缺失时段保留空白。</small>
              )}
              <small>
                首份结论 P50 {lag(data.lag.p50)} · P95 {lag(data.lag.p95)}　
                {known < v.config.alerts.min
                  ? "距离最低样本量还差 " + (v.config.alerts.min - known) + " 条"
                  : "完整窗口按小时判断"}
              </small>
            </>
          )}
        </section>
        <section className="panel padded stack">
          <h3>用户与业务结果</h3>
          <div className="between">
            差评率<b>{proportion(m.down, m.ratings)}</b>
          </div>
          <div className="between">
            业务达成率<b>{proportion(m.achieved, m.outcomes)}</b>
          </div>
          <small>
            已满观察期 {m.mature} 条，明确回执 {m.outcomes} 条。反馈只代表已评价的运行。
          </small>
          <div className="q-line">
            <small>
              投诉 {m.complaints} · 纠错 {m.corrections} · 转人工 {m.handoffs}
            </small>
          </div>
        </section>
      </div>
      <section className="panel padded stack">
        <div className="between">
          <h3>版本对比</h3>
          <small>同一策略快照 · {baseline ? "基线 " + baseline.version : "仅展示各版结果"}</small>
        </div>
        {summary.versions.map((x) => {
          const n = x.pass + x.fail,
            missing = v.config.alerts.min - n;
          const valid = x.version && baseline && baseline !== x && ready(x) && ready(baseline);
          return (
            <button key={x.version} className="q-compare" onClick={() => choose(x.version)}>
              <span>
                <b>{x.version || "未知版本"}</b>
                <small>
                  {x.total} 次运行 · 随机 {x.random}
                </small>
              </span>
              <span>
                通过 {proportion(x.pass, n)}
                <small>可判定 {proportion(n, x.random)}</small>
              </span>
              <span>
                违规 {x.scanned || x.critical ? x.critical : "—"} · 差评 {x.down}/{x.ratings}
                <small>
                  达成 {x.achieved}/{x.outcomes} · 缺字段或证据 {x.unknownEvidence}
                </small>
              </span>
              <span>
                {valid
                  ? "相差 " +
                    (100 * (x.pass / n - baseline.pass / (baseline.pass + baseline.fail))).toFixed(
                      1,
                    ) +
                    " 个百分点"
                  : missing > 0
                    ? "还差 " + missing + " 条"
                    : !x.version
                      ? "版本未知"
                      : ready(x)
                        ? baseline === x
                          ? "对照基线"
                          : "查看明细"
                        : "覆盖不足"}
              </span>
              <ChevronRight size={15} />
            </button>
          );
        })}
        <details>
          <summary>采集缺口与检查原因</summary>
          {summary.excluded.map((x) => (
            <p key={x.reason}>
              {x.reason}　{x.n}
            </p>
          ))}
          {data?.reasons.map((x) => (
            <p key={x.reason}>
              {x.reason}　{x.n}
            </p>
          ))}
          <small>按原因去重，同一运行可以命中多项。请同时检查版本间流量和缺失比例。</small>
        </details>
      </section>
    </>
  );
}
type Review = {
  id: string;
  resultId: string;
  cohort: string;
  held: boolean;
  text: Record<string, string>;
  dimensions?: unknown;
  evidence: { title: string; observed?: string }[];
  tools: [string, string][];
  observations?: string[];
};
type Label = {
  id: string;
  cohort: string;
  held: boolean;
  decision?: Verdict;
  auto: Verdict;
  judge: boolean;
  reason: string;
  trace: string;
  stale: boolean;
  conflict: boolean;
  renewable: boolean;
};
export function Reviews({ space, v, open, back }: Props & { back: () => void }) {
  const r = useRead<{ task?: Review; rows: Label[] }>(space, "&view=qualityReviews&id=" + v.id);
  const [decision, set] = useState<Verdict>("unknown"),
    [reason, edit] = useState(""),
    [error, fail] = useState("");
  const [busy, lock] = useState(false),
    [last, record] = useState("");
  const task = r.data?.task,
    rows = r.data?.rows ?? [],
    current = rows.filter((x) => !x.stale),
    recent = current.find((x) => x.id === last);
  function reload() {
    r.reload();
    edit("");
    set("unknown");
  }
  async function act(body: object) {
    lock(true);
    fail("");
    try {
      await request(space, "", body);
      record(task?.id ?? "");
      reload();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      lock(false);
    }
  }
  return (
    <section className="q stack">
      <div className="between">
        <button className="link" onClick={back}>
          <ArrowLeft size={16} />
          返回概览
        </button>
        <b>人工复核 · {v.config.name}</b>
      </div>
      {r.status}
      {error && <p className="error">{error}</p>}
      <div className="panel padded stack">
        <div className="between">
          <h3>盲审名单</h3>
          <small>
            已判 {current.filter((x) => x.decision).length} / {current.length}
          </small>
        </div>
        <p>每组固定抽取最多 30 条。约 20% 的会话预留给独立验证，两份名单不重复抽取同一运行。</p>
        {rows.some((x) => x.stale) && (
          <div className="notice">
            已排除 {rows.length - current.length} 条过期或跨组重复的记录，不计入一致率。
            {rows.some((x) => x.renewable) && "可为未判定的原名单成员更新证据。"}
          </div>
        )}
        <div className="row">
          {["random", "risk"]
            .filter((k) => !rows.some((x) => x.cohort === k) ||
              rows.some((x) => x.cohort === k && x.renewable))
            .map((k) => (
              <button
                key={k}
                disabled={busy}
                onClick={() => act({ type: "startQualityReview", id: v.id, cohort: k })}
              >
                {rows.some((x) => x.cohort === k)
                  ? k === "random" ? "更新随机样本证据" : "更新风险与反馈样本证据"
                  : k === "random" ? "抽取随机样本" : "抽取风险与反馈样本"}
              </button>
            ))}
          <button disabled={busy || !!reason.trim() && !error} onClick={() => { fail(""); reload(); }}>
            刷新名单
          </button>
        </div>
        {recent?.decision && (
          <div className="q-rule">
            上一条 · 人工{stateLabels[recent.decision]} · {recent.judge ? "Judge" : "规则"}
            {stateLabels[recent.auto]}
          </div>
        )}
        {task && (
          <>
            <h3>{task.cohort === "risk" ? "风险复核" : task.held ? "独立验证组" : "调参组"}</h3>
            {Object.entries(task.text).map(([key, x]) => (
              <div key={key}>
                <small>{key}</small>
                <p>{x}</p>
              </div>
            ))}
            {task.dimensions != null && <pre>{JSON.stringify(task.dimensions, null, 2)}</pre>}
            {task.evidence.map((e, i) => (
              <div key={i}>
                {e.title}　观察值 {e.observed ?? "未提供"}
              </div>
            ))}
            {task.observations && (
              <div>
                <b>调用事实 · 相同代号表示同值</b>
                {task.observations.map((x, i) => (
                  <p key={i}>{x}</p>
                ))}
              </div>
            )}
            <small>工具步骤　{task.tools.map((x) => x.join(" · ")).join("，") || "未记录"}</small>
            <div className="row">
              {(["pass", "fail", "unknown"] as const).map((x) => (
                <button
                  aria-pressed={decision === x}
                  className={decision === x ? "primary" : ""}
                  key={x}
                  onClick={() => set(x)}
                >
                  {stateLabels[x]}
                </button>
              ))}
            </div>
            <label>
              判断原因
              <textarea
                value={reason}
                onChange={(e) => edit(e.target.value)}
                placeholder="请勿填写客户信息"
              />
            </label>
            <button
              disabled={busy || !reason.trim()}
              onClick={() =>
                act({
                  type: "reviewQualityResult",
                  id: task.id,
                  resultId: task.resultId,
                  decision,
                  reason,
                })
              }
            >
              提交并揭示结果
            </button>
          </>
        )}
      </div>
      {["调参组", "独立验证组", "风险与反馈"].map((title, i) => {
        const group = rows.filter((x) =>
          i === 2 ? x.cohort === "risk" : x.cohort === "random" && x.held === !!i,
        );
        if (!group.length) return null;
        const done = group.filter((x) => x.decision && !x.stale),
          known = done.filter(
            (x) => (!v.config.judge || x.judge) && x.decision !== "unknown" && x.auto !== "unknown",
          ),
          miss = known.filter((x) => x.decision === "fail" && x.auto === "pass"),
          extra = known.filter((x) => x.decision === "pass" && x.auto === "fail");
        return (
          <div className="panel padded stack" key={title}>
            <h3>
              {title} · {v.config.judge ? "Judge" : "规则"}一致率{" "}
              {ratio(known.length - miss.length - extra.length, known.length)}
            </h3>
            <p>
              双方通过 {known.filter((x) => x.decision === "pass" && x.auto === "pass").length} ·
              双方未通过 {known.filter((x) => x.decision === "fail" && x.auto === "fail").length} ·
              双方可判 {known.length} · 漏判 {miss.length} · 误判 {extra.length} · 未评或弃判{" "}
              {done.length - known.length} · 来源变化 {group.filter((x) => x.stale && !x.conflict).length}
              {" "}· 跨组排除 {group.filter((x) => x.conflict).length}
            </p>
            {done.map((x) => (
              <button className="link" key={x.id} onClick={() => open(x.trace)}>
                人工{stateLabels[x.decision!]} · {x.judge ? "Judge" : "规则"}
                {stateLabels[x.auto]} · {x.reason}
              </button>
            ))}
          </div>
        );
      })}
    </section>
  );
}
