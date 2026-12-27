import { TrajectoryDetail, type CallView } from "./trajectory-detail";
import { ArrowLeft, ArrowUpRight, BookmarkPlus } from "lucide-react";
import { ServiceEvidence, type Timeline } from "./quality-services";
import { useState } from "react";
import { request, useRead } from "./requests";
import {
  stateLabels,
  type QualityEvidence,
  type QualityPolicyVersion,
  type QualityResult,
} from "../lib/quality";
import type { Sample } from "../lib/quality-worker";
import type { QualityProps } from "./quality";
export const qdate = (ms: string | number) =>
  new Date(Number(ms)).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
export function Reasons({ d }: { d: QualityResult }) {
  return (
    <small>
      {[d.random && "随机", d.risk && "风险加查", d.feedback && "反馈加查"]
        .filter(Boolean)
        .join(" · ") || "未抽中"}
    </small>
  );
}
export function Badge({ d }: { d: QualityResult }) {
  return <span className={"q-state " + d.state}>{stateLabels[d.state]}</span>;
}
export type DetailData = {
  events: Timeline;
  calls?: CallView[];
  reason?: string;
  sample?: Sample & { q_rev: number; q_due: number; technical: string; q_reason?: string };
  version: QualityPolicyVersion;
  history: { id: string; revision: number; decision: QualityResult; created: string }[];
  issues: { id: string; span_id: string; category: string; linked: boolean }[];
};
const poll = () => 6000;
export function QualityDetail({ space, id, open, trace, start, issue }: QualityProps) {
  const [error, fail] = useState("");
  const query = useRead<DetailData>(space, "&view=qualityResult&traceId=" + id, poll);
  const data = query.data,
    s = data?.sample,
    d = s?.decision,
    v = data?.version;
  const stale = s && (!s.valid || s.q_rev !== s.source_rev || s.cleaned);
  function mark(c?: QualityEvidence) {
    if (!s?.result_id || !v) return;
    const spanId = c?.spanId || "",
      category = c?.title.startsWith("禁止调用") ? "未经授权的操作" : "业务结果";
    const existing = data?.issues.find((i) => i.span_id === spanId && i.category === category);
    if (existing) return issue(existing.id);
    start({
      mark: true,
      traceId: id,
      spanId,
      quality: {
        id: s.result_id,
        category,
        description: [v.config.name + " · " + v.id.slice(0, 8), c?.title, c?.reason]
          .filter(Boolean)
          .join("　"),
        high: !!c?.critical,
      },
    });
  }
  return (
    <div className="stack">
      <div className="between">
        <button className="link" onClick={() => open("")}>
          <ArrowLeft size={16} />
          返回质量概览
        </button>
        <button onClick={() => trace(id)}>
          原始运行
          <ArrowUpRight size={15} />
        </button>
      </div>
      {query.status}
      {data?.reason && <div className="panel padded">{data.reason}</div>}
      {data && s && d && v && (
        <>
          <section className="panel padded stack">
            <div className="between">
              <div>
                <h3>
                  {v.config.agent} · {s.version || "未知版本"}
                </h3>
                <small>
                  {id}　{qdate(s.at)}
                </small>
              </div>
              <div className="row">
                <Reasons d={d} />
                <Badge d={d} />
              </div>
            </div>
            <small>
              {v.config.name} · 策略 {v.id.slice(0, 8)}　抽样桶 {d.bucket} / 10000　源修订{" "}
              {s.source_rev}　判定修订 {s.snapshot}
            </small>
            {stale && (
              <p role="alert">
                {s.cleaned ? "明细已清理" : s.q_reason || "来源已变化，等待重新核对"}
                。以下为历史结论。
              </p>
            )}
            {error && <div className="error">{error}</div>}
            <div className="row">
              {data.issues.map((i) => (
                <div className="row" key={i.id}>
                  <button onClick={() => issue(i.id)}>查看问题 · {i.category}</button>
                  {!i.linked && s.result_id && !stale && (
                    <button
                      onClick={async () => {
                        try {
                          await request(space, "", {
                            type: "linkQualityIssue",
                            issueId: i.id,
                            resultId: s.result_id,
                          });
                          query.reload();
                        } catch (e) {
                          fail((e as Error).message);
                        }
                      }}
                    >
                      关联本次结果
                    </button>
                  )}
                </div>
              ))}
              {!stale && s.result_id && (
                <button onClick={() => mark(d.checks.find((x) => x.state === "fail"))}>
                  <BookmarkPlus size={15} />
                  标记问题
                </button>
              )}
            </div>
          </section>
          <section className="panel padded stack">
            {d.trajectory && (
              <TrajectoryDetail
                result={d.trajectory}
                calls={stale ? undefined : data.calls}
                config={v.config.trajectory}
                open={stale ? undefined : (span) => trace(id, span)}
              />
            )}
            <h3>检查依据</h3>
            {d.checks.map((c, i) => (
              <div className="q-rule" key={i}>
                <div className="between">
                  <b>
                    {i + 1}　{c.title}
                  </b>
                  <span className={"q-state " + c.state}>{stateLabels[c.state]}</span>
                </div>
                <p>
                  {c.reason}
                  {c.observed && " · 观察值 " + c.observed}
                </p>
                <div className="row">
                  <small>
                    {c.critical
                      ? "严重违规"
                      : { must: "必过", hint: "提示", risk: "仅加查" }[c.mode]}
                  </small>
                  {c.spanId && (
                    <button className="link violet" onClick={() => trace(id, c.spanId)}>
                      查看步骤
                      <ArrowUpRight size={13} />
                    </button>
                  )}
                  {!stale && s.result_id && c.state === "fail" && (
                    <button className="link" onClick={() => mark(c)}>
                      登记此项
                    </button>
                  )}
                </div>
              </div>
            ))}
          </section>
          <ServiceEvidence
            space={space}
            traceId={id}
            resultId={stale || v.ends ? undefined : (s.result_id ?? undefined)}
            d={d}
            events={data.events}
            refresh={query.reload}
          />
          <section className="panel padded stack">
            <h3>版本与修订</h3>
            <details>
              <summary>查看生效时的策略快照</summary>
              <pre>{JSON.stringify(v.config, null, 2)}</pre>
            </details>
            {data.history.map((r) => (
              <details key={r.id}>
                <summary>
                  修订 {r.revision} · {qdate(r.created)} · {stateLabels[r.decision.state]}{" "}
                  {r.id !== s.result_id ? "（已替代）" : ""}
                </summary>
                <pre>{JSON.stringify(r.decision, null, 2)}</pre>
              </details>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
