import { useState } from "react";
import { ArrowLeft, Plus, Trash2, ShieldCheck } from "lucide-react";
import {
  ruleNames,
  ruleSchema,
  ruleTitle,
  stateLabels,
  policySchema,
  ratio,
  type QualityRule,
  type QualityPolicy,
  type QualityResult,
  type QualityPolicyVersion,
  type rollup,
} from "../lib/quality";
import { TrajectoryEditor } from "./trajectory-editor";
import { explanations, type Code } from "../lib/trajectory-match";
import type { Workspace } from "../lib/engine";
import { JudgeSettings, type Authorization } from "./quality-services";
import { request } from "./requests";

type Source = { agent: string; platform: string };
export type Draft = { id: string; revision: number; config: QualityPolicy };
export type Policies = { drafts: Draft[]; versions: QualityPolicyVersion[]; sources: Source[] };
type Trial = {
  authorization?: Authorization;
  fields: string[];
  tools: string[];
  today: number;
  limited: boolean;
  examined: number;
  excluded: Record<string, number>;
  counts: ReturnType<typeof rollup>;
  trajectoryImpact?: { extra: number; unseen: string[] };
  trajectoryCoverage?: {
    id: string;
    applicable: number;
    unknown: number;
    fail: number;
    reasons: Code[];
  }[];
  coverage: number[];
  examples: (QualityResult & { traceId: string })[];
};
function blank(kind: QualityRule["kind"]): QualityRule {
  if (kind === "status") return ruleSchema.parse({ kind });
  if (kind === "field") return ruleSchema.parse({ kind, path: "output.send_count", expected: 0 });
  return ruleSchema.parse({
    kind,
    tool: kind === "forbid" ? "send_message" : "create_draft",
    critical: kind === "forbid",
  });
}
function RuleEditor({
  r,
  change,
  remove,
  index,
}: {
  r: QualityRule;
  change: (r: QualityRule) => void;
  remove?: () => void;
  index: number;
}) {
  function patch(v: Partial<QualityRule>) {
    change({ ...r, ...v } as QualityRule);
  }
  return (
    <div className="q-rule">
      <div className="between">
        <b>检查 {index + 1}</b>
        {remove && (
          <button aria-label="移除检查" className="icon" onClick={remove}>
            <Trash2 size={15} />
          </button>
        )}
      </div>
      <div className="q-fields">
        <label>
          模板
          <select
            value={r.kind}
            onChange={(e) => change(blank(e.target.value as QualityRule["kind"]))}
          >
            {Object.entries(ruleNames).map(([k, x]) => (
              <option key={k} value={k}>
                {x}
              </option>
            ))}
          </select>
        </label>
        {r.kind !== "status" && (
          <label>
            {r.kind === "field" ? "来源工具（留空取根步骤）" : "工具步骤名"}
            <input
              list="q-tools"
              value={r.tool || ""}
              onChange={(e) => patch({ tool: e.target.value || undefined })}
            />
          </label>
        )}
        {r.kind === "field" && (
          <>
            <label>
              字段路径
              <input
                list="q-paths"
                value={r.path}
                onChange={(e) => patch({ path: e.target.value })}
              />
            </label>
            <label>
              类型
              <select
                value={typeof r.expected}
                onChange={(e) =>
                  patch({
                    op: "eq",
                    expected:
                      e.target.value === "number" ? 0 : e.target.value === "boolean" ? true : "",
                  })
                }
              >
                <option value="number">数字</option>
                <option value="string">文本</option>
                <option value="boolean">布尔值</option>
              </select>
            </label>
            <label>
              条件
              <select value={r.op} onChange={(e) => patch({ op: e.target.value as typeof r.op })}>
                <option value="eq">等于</option>
                {typeof r.expected === "number" && (
                  <>
                    <option value="gte">至少</option>
                    <option value="lte">至多</option>
                  </>
                )}
              </select>
            </label>
            <label>
              期望值
              {typeof r.expected === "boolean" ? (
                <select
                  value={String(r.expected)}
                  onChange={(e) => patch({ expected: e.target.value === "true" })}
                >
                  <option>true</option>
                  <option>false</option>
                </select>
              ) : (
                <input
                  type={typeof r.expected === "number" ? "number" : "text"}
                  value={r.expected}
                  onChange={(e) =>
                    patch({
                      expected:
                        typeof r.expected === "number" ? Number(e.target.value) : e.target.value,
                    })
                  }
                />
              )}
            </label>
          </>
        )}
        <label>
          判定方式
          <select
            value={r.mode}
            onChange={(e) =>
              patch({ mode: e.target.value as QualityRule["mode"], critical: false })
            }
          >
            <option value="must">必过</option>
            <option value="risk">仅触发加查</option>
            <option value="hint">仅提示</option>
          </select>
        </label>
        {r.mode === "must" && (
          <label className="q-check">
            <input
              type="checkbox"
              checked={r.critical}
              onChange={(e) => patch({ critical: e.target.checked })}
            />
            严重违规告警
          </label>
        )}
      </div>
    </div>
  );
}
type Props = {
  space: string;
  work: Workspace;
  sources: Source[];
  old?: Draft;
  initial?: QualityPolicy;
  back: () => void;
  done: (id: string) => void;
  trace: (id: string) => void;
};
export function PolicyEditor({ space, work, sources, old, initial, back, done, trace }: Props) {
  const [c, set] = useState<QualityPolicy>(
    () =>
      old?.config ??
      initial ?? {
        ...policySchema.parse({
          name: "线上规则检查",
          agent: "未设置",
          platform: "REST",
          unmarked: true,
          rules: [{ kind: "status" }],
        }),
        agent: sources[0]?.agent ?? "",
        platform: sources[0]?.platform ?? "REST",
        env: "prod",
        unmarked: false,
      },
  );
  const [draft, save] = useState(old),
    [trial, preview] = useState<Trial>(),
    [busy, wait] = useState(false),
    [error, fail] = useState(""),
    [notice, say] = useState(""),
    [limit, size] = useState(100);
  const [hook, address] = useState(""),
    [hookEnabled, enableHook] = useState(false);
  const [authorized, authorize] = useState(false);
  const [confirmed, confirm] = useState(false);
  function patch(d: Partial<QualityPolicy>) {
    set({ ...c, ...d });
    preview(undefined);
    authorize(false);
    confirm(false);
    say("");
    fail("");
  }
  const rules = (r: QualityRule[]) => patch({ rules: r });
  async function act(kind: "save" | "check" | "start") {
    wait(true);
    fail("");
    say("");
    try {
      const parsed = policySchema.safeParse(c);
      if (!parsed.success)
        throw Error(
          "请检查 " +
            parsed.error.issues[0].path.join(".") +
            " · " +
            parsed.error.issues[0].message,
        );
      const config = parsed.data;
      if (kind === "check") {
        authorize(false);
        confirm(false);
        const result = await request<Trial>(space, "", {
          type: "previewQualityPolicy",
          id: draft?.id,
          config,
          limit,
        });
        preview(result);
        return;
      }
      const saveBody = {
        type: "saveQualityPolicy",
        config,
        id: draft?.id,
        revision: draft?.revision,
      };
      const saved = await request<{ id: string; revision: number }>(space, "", saveBody);
      save({ ...saved, config });
      if (kind === "save") {
        say("草稿已保存");
        return;
      }
      const active = await request<{ id: string }>(space, "", {
        type: "activateQualityPolicy",
        ...saved,
        webhook: hookEnabled ? { address: hook, confirmed: true } : undefined,
        consent: authorized ? trial?.authorization?.consent : undefined,
      });
      done(active.id);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const m = trial?.counts;
  function host() {
    try {
      return new URL(hook).host;
    } catch {
      return "有效地址";
    }
  }
  return (
    <section className="stack">
      <div className="between">
        <button className="link" onClick={back}>
          <ArrowLeft size={15} />
          策略列表
        </button>
        <b>{draft ? "编辑草稿 · 修订 " + draft.revision : "新建策略"}</b>
      </div>
      <div className="panel padded stack">
        <h3>1　选择评测范围</h3>
        {sources.length > 0 && (
          <label>
            最近接入的来源
            <select
              value={sources.findIndex((x) => x.agent === c.agent && x.platform === c.platform)}
              onChange={(e) => {
                const s = sources[Number(e.target.value)];
                if (s) patch(s);
              }}
            >
              <option value="-1">手动填写</option>
              {sources.map((s, i) => (
                <option value={i} key={i}>
                  {s.agent} · {s.platform}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="q-fields">
          <label>
            策略名称
            <input value={c.name} onChange={(e) => patch({ name: e.target.value })} />
          </label>
          <label>
            Agent 名称
            <input value={c.agent} onChange={(e) => patch({ agent: e.target.value })} />
          </label>
          <label>
            来源平台
            <input value={c.platform} onChange={(e) => patch({ platform: e.target.value })} />
          </label>
          <label>
            版本（逗号分隔）
            <input
              placeholder="全部版本"
              value={c.versions.join(",")}
              onChange={(e) =>
                patch({ versions: e.target.value ? e.target.value.split(/[,，]/) : [] })
              }
            />
          </label>
          <label>
            环境字段
            <input value={c.envPath} onChange={(e) => patch({ envPath: e.target.value })} />
          </label>
          {!c.unmarked && (
            <label>
              环境值
              <input value={c.env || ""} onChange={(e) => patch({ env: e.target.value })} />
            </label>
          )}
          <label className="q-check">
            <input
              type="checkbox"
              checked={c.unmarked}
              onChange={(e) =>
                patch({ unmarked: e.target.checked, env: e.target.checked ? undefined : "prod" })
              }
            />
            仅环境未标注的运行
          </label>
          <label>
            场景字段（可选）
            <input
              list="q-paths"
              placeholder="attributes.scenario"
              value={c.scenarioPath || ""}
              onChange={(e) => patch({ scenarioPath: e.target.value || undefined })}
            />
          </label>
          <label>
            场景值
            <input
              placeholder="draft_only"
              value={c.scenario || ""}
              onChange={(e) => patch({ scenario: e.target.value || undefined })}
            />
          </label>
        </div>
        <small>同一 Agent 允许不同操作时，请限定场景。未设置场景将覆盖此范围内所有任务。</small>
      </div>
      <div className="panel padded stack">
        <h3>2　证据、规则与抽样</h3>
        <div className="q-fields">
          <label>
            随机抽样率（%）
            <input
              type="number"
              min="0"
              max="100"
              value={c.rate}
              onChange={(e) => patch({ rate: Number(e.target.value) })}
            />
          </label>
          <label className="q-check">
            <input
              type="checkbox"
              checked={c.completeTools}
              onChange={(e) => patch({ completeTools: e.target.checked })}
            />
            已确认完整采集工具调用
          </label>
        </div>
        <small>
          全量扫描本地规则。风险加查单列。无法确认工具采集完整时，不会根据缺失的调用判定违规或通过。
        </small>
        {c.rules.map((r, i) => (
          <RuleEditor
            key={i}
            index={i}
            r={r}
            change={(x) => rules(c.rules.map((z, j) => (j === i ? x : z)))}
            remove={c.rules.length > 1 ? () => rules(c.rules.filter((_, j) => i !== j)) : undefined}
          />
        ))}
        <div className="row">
          {Object.entries(ruleNames).map(([k, v]) => (
            <button
              disabled={c.rules.length >= 20}
              key={k}
              onClick={() => rules([...c.rules, blank(k as QualityRule["kind"])])}
            >
              <Plus size={14} />
              {v}
            </button>
          ))}
        </div>
      </div>
      <div className="panel padded">
        <TrajectoryEditor
          online
          space={space}
          datasets={work.datasets}
          value={c.trajectory}
          set={(trajectory) => patch({ trajectory })}
        />
      </div>
      <JudgeSettings {...{ c, patch, work }} />
      <div className="panel padded stack">
        <h3>站内告警与通知</h3>
        <small>
          按 UTC
          完整小时检查。达到最低样本量和可判定率后，连续两个窗口下降时触发。严重违规单条告警。
        </small>
        <div className="q-fields">
          {(
            ["min", "pass", "coverage", "drop", "negative", "business", "responseCoverage"] as const
          ).map((k) => (
            <label key={k}>
              {
                {
                  min: "最少已判定条数",
                  pass: "通过率下限 %",
                  coverage: "可判定率下限 %",
                  drop: "基线下降百分点",
                  negative: "差评率上限 %",
                  business: "业务失败率上限 %",
                  responseCoverage: "反馈与回执覆盖下限 %",
                }[k]
              }
              <input
                type="number"
                min="0"
                value={c.alerts[k] ?? ""}
                placeholder="不启用"
                onChange={(e) =>
                  patch({
                    alerts: {
                      ...c.alerts,
                      [k]: e.target.value ? Number(e.target.value) : undefined,
                    },
                  })
                }
              />
            </label>
          ))}
          <label>
            基线版本
            <input
              placeholder="例如 rc-42"
              value={c.alerts.baseline ?? ""}
              onChange={(e) =>
                patch({ alerts: { ...c.alerts, baseline: e.target.value || undefined } })
              }
            />
          </label>
        </div>
        <small>Webhook 仅发送告警编号、指标和计数。地址不写入草稿，启用新版时需重新授权。</small>
        <input
          type="password"
          autoComplete="off"
          aria-label="质量 Webhook"
          placeholder="可选的 HTTPS Webhook 地址"
          value={hook}
          onChange={(e) => {
            address(e.target.value);
            enableHook(false);
          }}
        />
        {hook && (
          <label className="q-check">
            <input
              type="checkbox"
              checked={hookEnabled}
              onChange={(e) => enableHook(e.target.checked)}
            />
            授权向 {host()} 投递质量告警
          </label>
        )}
      </div>
      <div className="panel padded stack">
        <h3>3　试算与启用</h3>
        <div className="row">
          <select
            aria-label="试算范围"
            value={limit}
            onChange={(e) => {
              size(+e.target.value);
              preview(undefined);
            }}
          >
            {[20, 100, 500].map((x) => (
              <option key={x} value={x}>
                最近 {x} 条
              </option>
            ))}
          </select>
          <button disabled={busy} onClick={() => act("check")}>
            本地试算
          </button>
          <small>不计入正式结果，不调用模型。</small>
        </div>
        {trial && m && (
          <div className="q-rule stack">
            <b>
              范围内 {m.total} / {trial.examined}　随机 {m.random}　加查 {m.risk}　去重后{" "}
              {m.selected}
            </b>
            <small>
              近一天预览 {trial.today} 条{trial.limited ? "，已达到预览上限" : ""}　
              {Object.entries(trial.excluded)
                .map(([x, n]) => x + " " + n)
                .join(" · ")}
            </small>
            {c.rules.map((r, i) => (
              <div key={i}>
                {ruleTitle(r)}　可判定 {trial.coverage[i]} / {m.total} ·{" "}
                {ratio(trial.coverage[i], m.total)}
              </div>
            ))}
            {trial.trajectoryImpact && (
              <p>
                轨迹规则额外加查 {trial.trajectoryImpact.extra} 条（已扣除随机与原有风险命中）
                {trial.trajectoryImpact.unseen.length > 0 && (
                  <strong>
                    　未观察到 {trial.trajectoryImpact.unseen.join("、")}
                    ，请核对工具映射和采集范围。
                  </strong>
                )}
              </p>
            )}
            {trial.trajectoryCoverage?.map((x) => (
              <div key={x.id}>
                轨迹 · {x.id}　适用 {x.applicable} · 可判定{" "}
                {ratio(x.applicable - x.unknown, x.applicable)} · 违规 {x.fail} · 未知 {x.unknown}{" "}
                {x.reasons.map((k) => explanations[k]).join("、")}
              </div>
            ))}
            <datalist id="q-tools">
              {trial.tools.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </datalist>
            <datalist id="q-paths">
              {trial.fields.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </datalist>
            <small>
              可用字段　{trial.fields.join("、") || "未记录结构化字段"}　工具　
              {trial.tools.join("、") || "未发现"}
            </small>
            {trial.examples.map((x) => (
              <div key={x.traceId} className="row">
                <button className="link violet" onClick={() => trace(x.traceId)}>
                  #{x.traceId.slice(-8)}
                </button>
                {stateLabels[x.state]}
                <small>{x.checks.map((y) => y.reason).join(" · ")}</small>
              </div>
            ))}
            {trial.authorization && (
              <>
                <b>
                  外发到 {trial.authorization.host} · {trial.authorization.model}
                </b>
                <small>
                  预览中符合模型评审条件 {trial.authorization.eligible} 条。按近一天来源量估算约{" "}
                  {trial.authorization.estimate ?? "未知"} 次 / 日，策略上限 {c.judge?.daily}{" "}
                  次。只发送以下可用字段与评分标准，自动脱敏仍需人工检查。
                </small>
                <pre>
                  {JSON.stringify(
                    {
                      材料: trial.authorization.example ?? "预览样本缺少合格材料",
                      评分标准: trial.authorization.dimensions,
                    },
                    null,
                    2,
                  )}
                </pre>
                <label className="q-check">
                  <input
                    type="checkbox"
                    checked={authorized}
                    onChange={(e) => authorize(e.target.checked)}
                  />
                  我已核对模型、材料与费用，授权按此范围外发
                </label>
              </>
            )}
            <label className="q-check">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => confirm(e.target.checked)}
              />
              确认范围和映射。仅接收启用后首次入库的运行，替换本策略旧生效版本。
            </label>
          </div>
        )}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="row">
          <button disabled={busy} onClick={() => act("save")}>
            保存草稿
          </button>
          <button
            className="primary"
            disabled={
              !confirmed || !trial || busy || (!!c.judge && !authorized) || (!!hook && !hookEnabled)
            }
            onClick={() => act("start")}
          >
            <ShieldCheck size={15} />
            启用策略
          </button>
          <small>{notice}</small>
        </div>
      </div>
    </section>
  );
}
