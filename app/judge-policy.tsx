"use client";
import { useEffect, useState } from "react";
import { ShieldCheck, RefreshCcw } from "lucide-react";
import type { Workspace } from "../lib/engine";
import {
  fieldLabels,
  modelMetrics,
  loopback,
  fieldsFor,
  targetLabels,
  rulesOnly,
  type Field,
  type Metric,
  type PolicyInput,
} from "../lib/judge-fields";

type Audit = {
  recorded: string;
  detail: {
    state: string;
    metric: Metric;
    revision: number;
    submittedRevision: number;
    model: string;
    fields: Field[];
    ms?: number;
    tokens?: number;
  };
};
const toggle = <T,>(list: T[], key: T) =>
  list.includes(key) ? list.filter((k) => k !== key) : [...list, key];
const demo: Record<Field, unknown> = {
  input: "将〈客户1〉的时间改为 7 天",
  reply: "已保存为草稿",
  tools: [{ name: "draft.save", ok: true }],
  args: { days: 30 },
  outputs: { id: "〈对象1〉" },
  rubric: [{ name: "准确", weight: 1, description: "符合用户指定时间" }],
  reference: "仅保存草稿",
  expected: { days: 7 },
};
export function JudgePolicyPanel({ space, work }: { space: string; work: Workspace }) {
  const [policy, setPolicy] = useState<PolicyInput>(rulesOnly);
  const [revision, setRevision] = useState(-1),
    [audit, setAudit] = useState<Audit[]>([]);
  const [error, setError] = useState(""),
    [saved, setSaved] = useState(""),
    [busy, setBusy] = useState(false);
  const [reload, refresh] = useState(0);
  const url = "/api/judge-policy?space=" + encodeURIComponent(space);
  function apply(json: { policy: PolicyInput & { revision: number }; audit: Audit[] }) {
    const { revision, ...fields } = json.policy;
    setPolicy(fields);
    setRevision(revision);
    setAudit(json.audit);
  }
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setSaved("");
    setRevision(-1);
    fetch(url, { signal: controller.signal, cache: "no-store" })
      .then((r) => r.json())
      .then((data) => {
        if (data.error) throw Error(data.error);
        if (!controller.signal.aborted) apply(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [url, reload]);
  function update(changes: Partial<PolicyInput>) {
    setSaved("");
    setError("");
    setPolicy((p) => ({ ...p, ...changes }));
  }
  async function save(next: PolicyInput) {
    setBusy(true);
    setSaved("");
    setError("");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ policy: next, revision }),
      });
      const json = await response.json();
      if (!response.ok) throw Error(json.error);
      apply(json);
      setSaved(next.target === "rules" ? "已停用本项目的模型评审" : "评审策略已保存");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const options = work.connections.filter(
    (c) => c.protocol === "chat" && loopback(c.url) === (policy.target === "local"),
  );
  const receiver = options.find((c) => c.id === policy.connectionId);
  const model = policy.target !== "rules";
  const invalid =
    model &&
    (!receiver ||
      !policy.metrics.length ||
      policy.metrics.some((k) => fieldsFor(policy, k).missing.length));
  return (
    <section className="panel padded stack">
      <div className="between">
        <h2>
          <ShieldCheck size={16} /> 项目评审策略
        </h2>
        <button type="button" disabled={busy} onClick={() => refresh((x) => x + 1)}>
          <RefreshCcw size={14} />
          刷新授权
        </button>
      </div>
      <p>
        仅约束本项目的模型评审。调用被测 Agent 和连接测试单独执行。停用后，已发出的请求仍可能完成。
      </p>
      {revision >= 0 && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save(policy);
          }}
        >
          <div className="split">
            <label>
              评审方式
              <select
                value={policy.target}
                disabled={busy}
                onChange={(e) => {
                  const target = e.target.value as PolicyInput["target"];
                  update({
                    ...rulesOnly,
                    target,
                    ...(target !== "rules" && {
                      metrics: ["rubric"],
                      fields: ["input", "reply", "rubric"],
                    }),
                  });
                }}
              >
                {Object.entries(targetLabels).map(([id, name]) => (
                  <option value={id} key={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            {model && (
              <label>
                评审连接
                <select
                  disabled={busy}
                  value={policy.connectionId}
                  onChange={(e) => update({ connectionId: e.target.value })}
                >
                  <option value="">请选择本项目的模型</option>
                  {options.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} · {c.model}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {model && (
            <>
              <p className="notice">
                {receiver
                  ? receiver.url
                  : options.length
                    ? "请选择接收方，再确认下方脱敏字段。"
                    : "请先在模型连接中添加对应的 Chat Completions 接口。"}
              </p>
              <h3>评审指标</h3>
              <div className="variants">
                {(Object.keys(modelMetrics) as Metric[]).map((id) => (
                  <label key={id} className="variant">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={policy.metrics.includes(id)}
                      onChange={() => update({ metrics: toggle(policy.metrics, id) })}
                    />
                    {modelMetrics[id]}
                  </label>
                ))}
              </div>
              <h3>允许发送的脱敏字段</h3>
              <div className="variants">
                {(Object.keys(fieldLabels) as Field[]).map((id) => (
                  <label key={id} className="variant">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={policy.fields.includes(id)}
                      onChange={() => update({ fields: toggle(policy.fields, id) })}
                    />
                    {fieldLabels[id]}
                  </label>
                ))}
              </div>
              <div className="notice stack">
                <b>授权预览 · 示例内容</b>
                {policy.metrics.map((metric) => {
                  const { fields, missing } = fieldsFor(policy, metric);
                  return (
                    <div key={metric}>
                      <strong>{modelMetrics[metric]}</strong>
                      {missing.length ? (
                        <p className="bad">
                          需允许 {missing.map((k) => fieldLabels[k]).join("、")}
                        </p>
                      ) : (
                        <details>
                          <summary>{fields.map((k) => fieldLabels[k]).join("、")}</summary>
                          <pre>
                            {JSON.stringify(
                              Object.fromEntries(fields.map((k) => [k, demo[k]])),
                              null,
                              2,
                            )}
                          </pre>
                        </details>
                      )}
                    </div>
                  );
                })}
                <p>
                  每项指标只传所需字段。多轮评审可能多次请求，产生模型费用。未授权字段不随旧任务自动增加。
                </p>
              </div>
            </>
          )}
          <div className="row">
            <button className="primary" disabled={busy || !!invalid}>
              保存评审策略
            </button>
            {revision > 0 && (
              <button type="button" disabled={busy} onClick={() => save(rulesOnly)}>
                停用模型评审
              </button>
            )}
            <small>版本 {revision}</small>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {saved && (
        <p role="status" className="good">
          {saved}
        </p>
      )}
      <details>
        <summary>最近评审请求 · {audit.length}</summary>
        {audit.length === 0 ? (
          <p>暂无请求</p>
        ) : (
          audit.map(({ recorded, detail: d }, i) => (
            <p key={i}>
              {new Date(recorded).toLocaleString()} · {d.model} · {modelMetrics[d.metric]} ·{" "}
              {d.state === "ok" ? "已返回" : d.state === "started" ? "已发起" : "请求失败"} · 授权{" "}
              {d.submittedRevision} / {d.revision} ·{" "}
              {d.fields.map((k) => fieldLabels[k]).join("、")} · {d.ms ?? "—"} ms ·{" "}
              {d.tokens ?? "—"} tokens
            </p>
          ))
        )}
      </details>
    </section>
  );
}

type MetricResult = {
  version: string;
  metrics: import("../lib/lab-grade").Diagnostic[];
  policyRevision: number;
};
export function ReviewDiagnostics({ value }: { value: unknown }) {
  if (value === "queued") return <p role="status">专项评审尚未完成，稍后点击上方刷新查看。</p>;
  if (!value || typeof value !== "object" || !("metrics" in value) || !Array.isArray(value.metrics))
    return (
      <p role="alert">
        {value && typeof value === "object" && "error" in value && typeof value.error === "string"
          ? value.error
          : "该评分版本没有专项评审记录。"}
      </p>
    );
  const { metrics, version, policyRevision } = value as MetricResult;
  return (
    <div className="stack">
      <p>
        {version} · 授权版本 {policyRevision} · 专项分数用于分析，任务结果由业务规则判定。
      </p>
      {metrics.map((m) => (
        <div className="notice" key={m.id}>
          <div className="between">
            <strong>{m.label}</strong>
            {m.status === "ok" && typeof m.score === "number" ? (
              <strong>{Math.round(m.score * 10000) / 100}%</strong>
            ) : m.status === "error" ? (
              <span className="bad">评审异常</span>
            ) : (
              <span>未执行</span>
            )}
          </div>
          <p>{m.reason || "未返回额外说明"}</p>
          {m.ms != null && (
            <small>
              {m.ms} ms{m.tokens ? " · " + m.tokens + " tokens" : ""}
            </small>
          )}
        </div>
      ))}
      <details>
        <summary>查看专项评审原始记录</summary>
        <pre>{JSON.stringify(value, null, 2)}</pre>
      </details>
    </div>
  );
}
