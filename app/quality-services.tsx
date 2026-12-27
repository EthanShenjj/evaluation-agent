import { useState } from "react";
import {
  judgeSchema,
  type QualityPolicy,
  type QualityResult,
  type FeedbackEvent,
  stateLabels,
} from "../lib/quality";
import type { Workspace } from "../lib/engine";
import { request, useRead } from "./requests";
export type Authorization = {
  consent: string;
  model: string;
  host: string;
  dimensions: { name: string; weight: number; description: string }[];
  example?: Record<string, string>;
  eligible: number;
  estimate: number | null;
};
type Judge = NonNullable<QualityPolicy["judge"]>;
export function JudgeSettings({
  work,
  c,
  patch,
}: {
  work: Workspace;
  c: QualityPolicy;
  patch: (x: Partial<QualityPolicy>) => void;
}) {
  const j = c.judge;
  const rubrics = work.rubrics.filter((r) =>
    work.connections.some((x) => x.id === r.connectionId && x.protocol === "chat"),
  );
  const set = (x: Partial<Judge>) => j && patch({ judge: { ...j, ...x } });
  return (
    <div className="panel padded stack">
      <h3>模型评审与业务反馈</h3>
      <label className="q-check">
        <input
          type="checkbox"
          disabled={!rubrics.length}
          checked={!!j}
          onChange={(e) =>
            patch({
              judge: e.target.checked
                ? judgeSchema.parse({
                    mode: "observe",
                    rubricId: rubrics[0].id,
                    instruction: "input",
                    answer: "output",
                    daily: 50,
                    projectDaily: 50,
                  })
                : undefined,
            })
          }
        />
        使用 LLM Judge
      </label>
      <small>
        {rubrics.length
          ? "默认仅用本地规则。观察模式单列评审结果，必过模式将材料不足计为无法判断。"
          : "可先用本地规则。启用模型评审需先在模型连接和评分器中配置对话模型与标准。"}
      </small>
      {j && (
        <>
          <div className="q-fields">
            <label>
              评分器
              <select value={j.rubricId} onChange={(e) => set({ rubricId: e.target.value })}>
                {rubrics.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} · 合格线 {r.threshold}
                  </option>
                ))}
              </select>
            </label>
            <label>
              评分模式
              <select
                value={j.mode}
                onChange={(e) => set({ mode: e.target.value as Judge["mode"] })}
              >
                <option value="observe">观察</option>
                <option value="must">必过</option>
              </select>
            </label>
            <label className="q-check">
              <input
                type="checkbox"
                checked={j.risk}
                onChange={(e) => set({ risk: e.target.checked })}
              />
              允许风险加查外发
            </label>
            {(["instruction", "answer", "reference"] as const).map((k) => (
              <label key={k}>
                {
                  {
                    instruction: "已脱敏指令",
                    answer: "最终回答",
                    reference: "来源片段（事实依据评审必填）",
                  }[k]
                }
                <input
                  value={j[k] || ""}
                  list="q-paths"
                  onChange={(e) => set({ [k]: e.target.value || undefined })}
                />
              </label>
            ))}
            <label className="q-check">
              <input
                type="checkbox"
                checked={j.requiresReference}
                onChange={(e) => set({ requiresReference: e.target.checked })}
              />
              需事实来源
            </label>
            {(
              [
                "daily",
                "projectDaily",
                "inputBytes",
                "outputTokens",
                "tokenLimit",
                "pricePerMillion",
                "usdLimit",
              ] as const
            ).map((k) => (
              <label key={k}>
                {
                  {
                    daily: "策略每日请求数",
                    projectDaily: "项目每日请求数",
                    inputBytes: "单次材料字节上限",
                    outputTokens: "输出 Token 上限",
                    tokenLimit: "每日 Token 上限",
                    pricePerMillion: "每百万 Token 美元单价上界",
                    usdLimit: "每日美元上限",
                  }[k]
                }
                <input
                  type="number"
                  min="0"
                  value={j[k] ?? ""}
                  placeholder="未设置"
                  onChange={(e) =>
                    set({ [k]: e.target.value ? Number(e.target.value) : undefined })
                  }
                />
              </label>
            ))}
          </div>
          <small>
            UTC 日结，项目单并发，每次最多 30
            秒。各生效策略中最小的项目请求上限优先。费用按提供的单价估算，实际账单以供应商为准。已判失败的必过规则不重复送审。
          </small>
        </>
      )}
      <div className="q-fields">
        <label>
          反馈观察期（小时）
          <input
            type="number"
            value={c.feedbackHours}
            onChange={(e) => patch({ feedbackHours: +e.target.value })}
          />
        </label>
        <label>
          业务结果来源（可选）
          <input
            value={c.outcomeSource || ""}
            onChange={(e) => patch({ outcomeSource: e.target.value || undefined })}
            placeholder="crm"
          />
        </label>
        <label>
          业务指标名
          <input
            value={c.outcomeKey || ""}
            onChange={(e) => patch({ outcomeKey: e.target.value || undefined })}
            placeholder="draft_saved"
          />
        </label>
      </div>
    </div>
  );
}
type Key = { source: string; suffix: string; types: string[] };
type Usage = {
  cleanup: { days: number; eligible: number };
  keys: Key[];
  events: { status: string; n: number }[];
  jobs: { queued: number; oldest: number };
  usage: {
    requests: number;
    tokens: number;
    unreported: number;
    errors: number;
    cost: number | null;
  };
};
const poll = () => 8000;
export function QualityServices({ space }: { space: string }) {
  const u = useRead<Usage>(space, "&view=qualityUsage", poll);
  const [source, set] = useState(""),
    [business, trust] = useState(false),
    [token, show] = useState(""),
    [err, fail] = useState("");
  async function manage(action: string, k?: Key) {
    if (k && !confirm("将使旧密钥立即失效，继续吗？")) return;
    fail("");
    show("");
    try {
      const { token } = await request<{ token?: string }>(space, "", {
        type: "manageFeedbackKey",
        action,
        source: k?.source || source,
        suffix: k?.suffix,
        types: k?.types ?? [
          "rating",
          "complaint",
          "correction",
          "handoff",
          ...(business ? ["outcome"] : []),
        ],
      });
      show(token || "");
      u.reload();
      set("");
      trust(false);
    } catch (e) {
      fail((e as Error).message);
    }
  }
  const m = u.data?.usage;
  return (
    <section className="panel padded stack">
      <h3>评审用量与反馈接入</h3>
      {u.status}
      {m && (
        <small>
          项目今日 UTC · 请求 {m.requests} 次 · 已报 {m.tokens} Token · 未报告用量 {m.unreported} 次
          · 估算 {m.cost == null ? "未知" : "$" + m.cost.toFixed(4)} · 异常 {m.errors} 次 ·
          排队与在途 {u.data?.jobs.queued}
        </small>
      )}
      {u.data && (
        <small>
          每日清理超过 {u.data.cleanup.days} 天的未引用评测明细。当前可清理{" "}
          {u.data.cleanup.eligible} 条，保留汇总和原始 Trace。
        </small>
      )}
      <p>
        在业务服务端使用专用密钥向 <code>/api/v1/feedback</code> 写入评价。请勿在浏览器端嵌入密钥。
      </p>
      <div className="row">
        <input
          placeholder="反馈来源，如 crm"
          value={source}
          onChange={(e) => set(e.target.value)}
        />
        <label className="q-check">
          <input type="checkbox" checked={business} onChange={(e) => trust(e.target.checked)} />
          信任业务结果回执
        </label>
        <button disabled={!source} onClick={() => manage("create")}>
          生成反馈密钥
        </button>
      </div>
      {token && (
        <div className="q-rule">
          <b>密钥仅显示一次，请立即保存</b>
          <code>{token}</code>
          <button onClick={() => show("")}>已保存，隐藏</button>
        </div>
      )}
      {err && <p className="error">{err}</p>}
      {u.data?.keys.map((k) => (
        <div className="between" key={k.source}>
          <span>
            {k.source} · …{k.suffix} {k.types.includes("outcome") ? "· 可信回执" : ""}
          </span>
          <div className="row">
            <button onClick={() => manage("replace", k)}>轮换</button>
            <button onClick={() => manage("revoke", k)}>吊销</button>
          </div>
        </div>
      ))}
      <small>{u.data?.events.map((e) => e.status + " " + e.n).join(" · ")}</small>
    </section>
  );
}
export type Timeline = { source: string; body: FeedbackEvent; status: string }[];
export function ServiceEvidence({
  space,
  traceId,
  resultId,
  d,
  events,
  refresh,
}: {
  space: string;
  traceId: string;
  resultId?: string;
  d: QualityResult;
  events: Timeline;
  refresh: () => void;
}) {
  const [err, fail] = useState(""),
    [busy, wait] = useState(false);
  const j = d.judge;
  async function retry() {
    if (!confirm("重新评审会发送已授权材料，并占用一次新的请求额度。是否继续？")) return;
    wait(true);
    try {
      await request(space, "", {
        type: "retryQualityJudge",
        traceId,
        resultId,
        confirmed: true,
        requestId: crypto.randomUUID(),
      });
      refresh();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  if (!j && !events.length) return null;
  return (
    <div className="panel padded stack">
      {j && (
        <>
          <h3>
            模型评审 · {stateLabels[j.state]} {j.score != null && j.score.toFixed(2)}
          </h3>
          <small>{j.reason}</small>
          {j.details?.map((x) => (
            <p key={x.name}>
              {x.name}　{x.score} / 4　{x.reason}
            </p>
          ))}
          {j.state === "unknown" && resultId && (
            <div>
              <button disabled={busy} onClick={retry}>
                确认重新评审
              </button>
            </div>
          )}
          {err && <div className="error">{err}</div>}
        </>
      )}
      {events.length > 0 && (
        <>
          <h3>反馈时间线</h3>
          {events.map(({ source, body: b, status }) => (
            <div className="between" key={source + b.eventId}>
              <b>
                {source} · {b.type} {b.value} · {b.action}
              </b>
              <small>
                {new Date(b.occurredAt).toLocaleString()} · {status} · {b.reasonCode}
              </small>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
