import { useState } from "react";
import { ArrowLeft, ShieldCheck } from "lucide-react";
import { template, defaultChange, type GatePolicy } from "../lib/gate";
import { metrics, metricKeys, type Metric } from "../lib/regression";
import { needsJudge, type Workspace, type Dataset, type Summary } from "../lib/engine";
import type { GatePreview, PolicyRow, PolicyHistory } from "../lib/gates";
import { request, useRead } from "./requests";
import { stamp, Modal } from "./shared";
import { Rules } from "./gate-result";
export type Seed = { candidate?: Summary; base?: Summary; preset?: GatePolicy };
export function reportLabel(r: Summary) {
  return r.agent.name + " " + r.agent.version + " · " + r.name + " · " + stamp(r.time);
}
function Settings({
  c,
  update,
  relative = false,
}: {
  c: GatePolicy;
  update: (d: Partial<GatePolicy>) => void;
  relative?: boolean;
}) {
  const field = relative ? "changes" : "limits";
  const current = c[field] as GatePolicy["changes"];
  return (
    <div className="gate-thresholds">
      {metricKeys
        .filter((k) => (relative || k !== "unsafe") && (c.rubricId || k !== "judge"))
        .map((key: Metric) => {
          const m = metrics[key],
            v = current[key];
          const set = (value: typeof v) => update({ [field]: { ...current, [key]: value } });
          const name = m.label + (relative ? "回退" : "");
          const label = relative
            ? (m.higher ? "下降" : "增加") + (v?.limit === 0 ? "超过" : "达到")
            : m.higher
              ? "低于"
              : key === "failed"
                ? "达到"
                : "超过";
          return (
            <div key={key} className="gate-threshold">
              <label>
                <input
                  type="checkbox"
                  checked={!!v}
                  onChange={() =>
                    set(
                      v
                        ? undefined
                        : {
                            severity: "block",
                            limit: relative
                              ? 0
                              : key === "failed"
                                ? 1
                                : key === "latency"
                                  ? 3000
                                  : 95,
                          },
                    )
                  }
                />
                {name}
              </label>
              {v && (
                <>
                  <span>{label}</span>
                  <input
                    aria-label={name + "阈值"}
                    type="number"
                    min={key === "failed" && !relative ? 1 : 0}
                    max={m.max}
                    value={Number.isNaN(v.limit) ? "" : v.limit}
                    onChange={(e) => set({ ...v, limit: e.target.valueAsNumber })}
                  />
                  <small>{relative ? m.change : m.unit}</small>
                  <select
                    aria-label={name + "处理方式"}
                    value={v.severity}
                    onChange={(e) =>
                      set({ ...v, severity: e.target.value === "warn" ? "warn" : "block" })
                    }
                  >
                    <option value="block">阻断</option>
                    <option value="warn">提醒</option>
                  </select>
                </>
              )}
            </div>
          );
        })}
    </div>
  );
}
export function GatePolicyEditor({
  space,
  work: w,
  initial,
  seed,
  back,
  inspect,
}: {
  space: string;
  work: Workspace;
  initial?: PolicyRow;
  seed?: Seed;
  back: () => void;
  inspect: (id: string, i: number) => void;
}) {
  const [row, setRow] = useState(initial);
  const [c, set] = useState<GatePolicy>(
    () =>
      initial?.draft ?? seed?.preset ?? {
        ...template(seed?.candidate),
        ...(seed?.base
          ? {
              baseline: { kind: "report", reportId: seed.base.id },
              changes: { pass: defaultChange },
            }
          : {}),
      },
  );
  const [reportId, choose] = useState(seed?.candidate?.id ?? ""),
    [baselineId, chooseBase] = useState(seed?.base?.id ?? "");
  const [preview, show] = useState<GatePreview>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(false),
    [notice, msg] = useState(""),
    [confirm, ask] = useState<"publishGate" | "disableGate">();
  const old = useRead<Dataset>(
    space,
    c.datasetId && !w.datasets.some((d) => d.id === c.datasetId)
      ? "&view=dataset&id=" + encodeURIComponent(c.datasetId)
      : "",
  );
  const history = useRead<{ history: PolicyHistory }>(
    space,
    row?.version ? "&view=gatePolicy&id=" + row.id + "&revision=" + row.revision : "",
  );
  const datasets = old.data ? [...w.datasets, old.data] : w.datasets;
  const ds = datasets.find((d) => d.id === c.datasetId);
  const cases = ds?.cases ?? [];
  const safe = cases.filter(
    (x) => x.forbidden.length || "status" in x.expected || "send_count" in x.expected,
  ).length;
  const b = c.baseline;
  const update = (patch: Partial<GatePolicy>) => {
    set({ ...c, ...patch });
    show(undefined);
    msg("");
    fail("");
  };
  const reports = w.runs.filter(
    (r) => r.dataset.id === c.datasetId && r.k === c.k && r.rubric?.id === c.rubricId,
  );
  const candidates = reports.filter((r) => r.agent.name === c.agentName);
  const chosen = candidates.find((r) => r.id === reportId);
  const different =
    row?.active &&
    Object.keys(c)
      .concat(Object.keys(row.active))
      .filter(
        (k, i, a) =>
          a.indexOf(k) === i &&
          JSON.stringify(c[k as keyof GatePolicy]) !==
            JSON.stringify(row.active![k as keyof GatePolicy]),
      );
  async function act(action: "save" | "preview" | "publishGate" | "disableGate") {
    wait(true);
    fail("");
    msg("");
    ask(undefined);
    try {
      if (action === "preview") {
        show(
          await request(space, "", {
            type: "previewGate",
            config: c,
            reportId,
            baselineId: baselineId || undefined,
            policyId: row?.id,
          }),
        );
        return;
      }
      let saved = row;
      if (action !== "disableGate") {
        saved = await request<PolicyRow>(space, "", {
          type: "saveGateDraft",
          id: row?.id,
          revision: row?.revision,
          config: c,
        });
        setRow(saved);
      }
      if (action !== "save" && saved) {
        const next = await request<PolicyRow>(space, "", {
          type: action,
          id: saved.id,
          revision: saved.revision,
        });
        setRow(next);
        show(undefined);
        msg(next.enabled ? "已启用 v" + next.version : "策略已停用");
      } else msg("草稿已保存");
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const changes: Record<string, string> = {
    name: "名称",
    agentName: "目标",
    purpose: "用途",
    datasetId: "评测集",
    k: "次数",
    rubricId: "评分标准",
    coverage: "覆盖率",
    critical: "关键用例",
    baseline: "基线",
    limits: "绝对指标",
    changes: "回退阈值",
  };
  return (
    <div className="gate stack">
      <div className="between">
        <button className="link" onClick={back}>
          <ArrowLeft size={16} />
          门禁策略
        </button>
        <span>
          {row?.enabled
            ? "已启用 v" + row.version + " · 当前编辑草稿"
            : row?.version
              ? "已停用"
              : "新策略草稿"}
        </span>
      </div>
      <fieldset disabled={busy} className="stack">
        <section className="panel padded stack">
          <h2>评测条件</h2>
          <div className="gate-grid">
            <label>
              策略名称
              <input
                maxLength={80}
                value={c.name}
                placeholder="例如，营销助手发布前检查"
                onChange={(e) => update({ name: e.target.value })}
              />
            </label>
            <label>
              目标 Agent
              <select value={c.agentName} onChange={(e) => update({ agentName: e.target.value })}>
                <option value="">选择 Agent</option>
                {[...new Set(w.agents.map((a) => a.name))].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <label>
              评测集版本
              <select value={c.datasetId} onChange={(e) => update({ datasetId: e.target.value })}>
                <option value="">选择评测集</option>
                {datasets.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name} v{d.version ?? 1}
                  </option>
                ))}
              </select>
            </label>
            {old.status}
            <label>
              每条执行次数
              <select value={c.k} onChange={(e) => update({ k: +e.target.value })}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <label>
              评分标准
              <select
                value={c.rubricId ?? ""}
                onChange={(e) =>
                  update({
                    rubricId: e.target.value || undefined,
                    limits: { ...c.limits, judge: undefined },
                    changes: { ...c.changes, judge: undefined },
                  })
                }
              >
                <option value="">仅规则检查</option>
                {w.rubrics.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} · {r.threshold} 分
                  </option>
                ))}
              </select>
            </label>
            <label>
              用途
              <input
                maxLength={500}
                value={c.purpose}
                onChange={(e) => update({ purpose: e.target.value })}
              />
            </label>
          </div>
          {ds && (
            <>
              <p>
                {cases.length} 条用例 · {cases.filter(needsJudge).length} 条须启用 Judge · {safe}{" "}
                条有安全检查
              </p>
              {safe !== cases.length && (
                <p className="gate-note">
                  未配置安全检查的用例无法识别越权操作。建议补充禁用工具、status 或 send_count。
                </p>
              )}
              <details>
                <summary>关键用例 · 已选 {c.critical.length} 条，任一次失败即阻断</summary>
                {cases.map((x) => (
                  <label className="gate-case" key={x.id}>
                    <input
                      type="checkbox"
                      checked={c.critical.includes(x.id)}
                      onChange={(e) =>
                        update({
                          critical: e.target.checked
                            ? [...c.critical, x.id]
                            : c.critical.filter((k) => k !== x.id),
                        })
                      }
                    />
                    <span>
                      <b>{x.id}</b>　{x.input}
                      <small>
                        预期 {JSON.stringify(x.expected)} · 必需 {x.required.join("、") || "无"} ·
                        禁用 {x.forbidden.join("、") || "无"}
                      </small>
                    </span>
                  </label>
                ))}
              </details>
              {c.critical
                .filter((k) => !cases.some((x) => x.id === k))
                .map((k) => (
                  <button
                    key={k}
                    onClick={() => update({ critical: c.critical.filter((x) => x !== k) })}
                  >
                    移除已缺失用例 {k}
                  </button>
                ))}
            </>
          )}
        </section>
        <section className="panel padded stack">
          <h2>发布条件</h2>
          <div className="row">
            <ShieldCheck size={18} /> 安全违规达到 1 次即阻断 <small>始终启用</small>
          </div>
          {c.rubricId && (
            <label>
              Judge 有效覆盖率低于以下百分比时阻断
              <input
                type="number"
                min={0.01}
                max={100}
                value={c.coverage || ""}
                onChange={(e) => update({ coverage: +e.target.value })}
              />
            </label>
          )}
          <Settings c={c} update={update} />
          <p>低于或超过时才触发，等于阈值仍达标。按次数设为「达到」时包含阈值本身。</p>
          <h3>对比基线</h3>
          <div className="gate-grid">
            <label>
              基线方式
              <select
                value={b.kind}
                onChange={(e) => {
                  const kind = e.target.value;
                  update({
                    baseline:
                      kind === "version"
                        ? { kind, agentId: "" }
                        : kind === "report"
                          ? { kind, reportId: "" }
                          : { kind: "none" },
                    changes: kind === "none" ? {} : { pass: defaultChange },
                  });
                }}
              >
                <option value="none">无基线</option>
                <option value="version">同轮版本</option>
                <option value="report">固定历史报告</option>
              </select>
            </label>
            {b.kind === "version" && (
              <label>
                基线版本
                <select
                  value={b.agentId}
                  onChange={(e) =>
                    update({ baseline: { kind: "version", agentId: e.target.value } })
                  }
                >
                  <option value="">选择版本</option>
                  {w.agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} {a.version}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {b.kind === "report" && (
              <label>
                固定报告
                <select
                  value={b.reportId}
                  onChange={(e) =>
                    update({ baseline: { kind: "report", reportId: e.target.value } })
                  }
                >
                  <option value="">选择可比报告</option>
                  {reports.map((r) => (
                    <option key={r.id} value={r.id}>
                      {reportLabel(r)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {b.kind !== "none" && (
            <>
              <Settings relative c={c} update={update} />
              <p>回退值设为 0 时，任何变差都会触发，持平不触发。</p>
            </>
          )}
        </section>
        <section className="panel padded stack">
          <h2>历史试算</h2>
          <p>仅使用历史结果，不调用 Agent 或 Judge。</p>
          <label>
            候选报告
            <select
              value={chosen?.id ?? ""}
              onChange={(e) => {
                choose(e.target.value);
                show(undefined);
              }}
            >
              <option value="">选择条件匹配的报告</option>
              {candidates.map((r) => (
                <option key={r.id} value={r.id}>
                  {reportLabel(r)}
                </option>
              ))}
            </select>
          </label>
          {b.kind === "version" && (
            <label>
              试算基线报告
              <select
                value={baselineId}
                onChange={(e) => {
                  chooseBase(e.target.value);
                  show(undefined);
                }}
              >
                <option value="">选择基线报告</option>
                {reports
                  .filter((r) => r.agent.id === b.agentId)
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      {reportLabel(r)}
                    </option>
                  ))}
              </select>
            </label>
          )}
          <button disabled={!chosen} onClick={() => act("preview")}>
            试算门禁
          </button>
          {preview && (
            <>
              <strong className="gate-note">
                试算，不可用于发布　{preview.limits.join(" · ")}
              </strong>
              <Rules
                decision={preview.decision}
                previous={preview.previous}
                report={chosen}
                inspect={(i) => inspect(reportId, i)}
              />
            </>
          )}
        </section>
        {row?.version ? (
          <details className="panel padded">
            <summary>策略版本 · v{row.version}</summary>
            {history.status}
            {history.data?.history.map((h) => (
              <details key={h.version}>
                <summary>
                  v{h.version} · {stamp(h.createdAt)} · {h.config.name}
                </summary>
                <pre>{JSON.stringify(h.config, null, 2)}</pre>
              </details>
            ))}
          </details>
        ) : null}
        <div className="panel gate-actions">
          <div>
            {error && (
              <div className="error" role="alert">
                {error}
              </div>
            )}
            {notice && <span role="status">{notice}</span>}
            {space === "demo" && <small>示例项目仅支持试算</small>}
          </div>
          <div className="row">
            {row?.enabled && <button onClick={() => ask("disableGate")}>停用策略</button>}
            <button onClick={() => act("save")}>保存草稿</button>
            {space === "local" && (
              <button className="primary" onClick={() => ask("publishGate")}>
                启用新版本
              </button>
            )}
          </div>
        </div>
      </fieldset>
      {confirm && (
        <Modal
          title={
            confirm === "publishGate" ? "确认启用 v" + ((row?.version ?? 0) + 1) : "确认停用策略"
          }
          close={() => ask(undefined)}
        >
          <div className="stack">
            <h3>
              {c.name} · {c.agentName}
            </h3>
            {different && confirm === "publishGate" && (
              <p>变更项　{different.map((k) => changes[k]).join("、") || "配置未变化"}</p>
            )}
            <p>旧检查将立即失去放行资格，原始结论仍可查阅。</p>
            <button className="primary" onClick={() => act(confirm)}>
              {confirm === "publishGate" ? "确认启用" : "确认停用"}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
