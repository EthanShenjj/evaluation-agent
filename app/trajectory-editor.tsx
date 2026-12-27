import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import {
  trajectorySchema,
  trajectoryRuleSchema,
  describeRule,
  kinds,
  modeNames,
  operators,
  requiredPaths,
  type Trajectory,
  type TrajectoryRule,
  type Condition,
  type Prerequisite,
  type Edge,
} from "../lib/trajectory";
import { sampleRecord, draftConstraints } from "../lib/trajectory-sample";
import type { Dataset, Workspace } from "../lib/engine";
import type { TrajectoryResult } from "../lib/trajectory-match";
import { TrajectoryDetail, type CallView } from "./trajectory-detail";
import { request } from "./requests";

const blankCondition = (): Condition => ({ path: "output.allowed", op: "eq", value: true });
const blankStep = (): Prerequisite => ({ tool: "check_permission", on: "success", conditions: [] });
function conditionForm(c: Condition, set: (c: Condition) => void) {
  return (
    <div className="tr-line">
      <input
        aria-label="条件字段"
        value={c.path}
        onChange={(e) => set({ ...c, path: e.target.value })}
      />
      <select
        aria-label="比较符"
        value={c.op}
        onChange={(e) => set({ ...c, op: e.target.value as Condition["op"] })}
      >
        {Object.entries(operators).map(([k, t]) => (
          <option key={k} value={k}>
            {t}
          </option>
        ))}
      </select>
      <select
        aria-label="常量类型"
        value={typeof c.value}
        onChange={(e) =>
          set({
            ...c,
            value: e.target.value === "boolean" ? true : e.target.value === "number" ? 0 : "",
            op: "eq",
          })
        }
      >
        <option value="string">文本</option>
        <option value="number">数字</option>
        <option value="boolean">布尔</option>
      </select>
      {typeof c.value === "boolean" ? (
        <select
          aria-label="条件值"
          value={String(c.value)}
          onChange={(e) => set({ ...c, value: e.target.value === "true" })}
        >
          <option>true</option>
          <option>false</option>
        </select>
      ) : (
        <input
          aria-label="条件值"
          type={typeof c.value === "number" ? "number" : "text"}
          step="any"
          value={c.value}
          onChange={(e) =>
            set({
              ...c,
              value: typeof c.value === "number" ? Number(e.target.value) : e.target.value,
            })
          }
        />
      )}
    </div>
  );
}
function Steps({
  steps,
  edges,
  edit,
  pair = false,
}: {
  steps: Prerequisite[];
  edges: Edge[];
  edit: (f: (s: Prerequisite[], e: Edge[]) => void) => void;
  pair?: boolean;
}) {
  return (
    <div className="tr-steps">
      {steps.map((s, i) => (
        <div key={i}>
          <div className="tr-line">
            <b>{i + 1}</b>
            <input
              aria-label={"前置工具 " + (i + 1)}
              value={s.tool}
              onChange={(ev) => edit((a) => (a[i].tool = ev.target.value))}
            />
            <select
              aria-label="前置状态"
              value={s.on}
              onChange={(ev) => edit((a) => (a[i].on = ev.target.value as Prerequisite["on"]))}
            >
              <option value="success">成功</option>
              <option value="attempt">尝试</option>
            </select>
            {!pair && steps.length > 1 && (
              <button
                type="button"
                className="link"
                onClick={() => {
                  if (
                    (edges[i].equal.length || edges[i - 1]?.equal.length) &&
                    !window.confirm("删除此步骤会移除相邻字段等式。删除后请重新核对关联字段。")
                  )
                    return;
                  edit((a, b) => {
                    a.splice(i, 1);
                    b.splice(i, 1);
                    if (i) b[i - 1] = { equal: [] };
                  });
                }}
              >
                删除步骤
              </button>
            )}
          </div>
          {s.conditions.map((c, j) => (
            <div key={j}>
              {conditionForm(c, (v) => edit((a) => (a[i].conditions[j] = v)))}
              <button
                type="button"
                className="link"
                onClick={() => edit((a) => a[i].conditions.splice(j, 1))}
              >
                移除条件
              </button>
            </div>
          ))}
          {edges[i].equal.map(([left, right], j) => (
            <div className="tr-line" key={j}>
              <input
                aria-label="前一步字段"
                value={left}
                onChange={(ev) => edit((_, b) => (b[i].equal[j][0] = ev.target.value))}
              />
              ＝
              <input
                aria-label="下一步字段"
                value={right}
                onChange={(ev) => edit((_, b) => (b[i].equal[j][1] = ev.target.value))}
              />
              <button
                type="button"
                className="link"
                onClick={() => edit((_, b) => b[i].equal.splice(j, 1))}
              >
                移除等式
              </button>
            </div>
          ))}
          <div className="tr-actions">
            <button
              type="button"
              className="link"
              disabled={s.conditions.length >= 3}
              onClick={() => edit((a) => a[i].conditions.push(blankCondition()))}
            >
              ＋ 前置条件
            </button>
            <button
              type="button"
              className="link"
              disabled={edges[i].equal.length >= 3}
              onClick={() => edit((_, b) => b[i].equal.push(["output.id", "input.id"]))}
            >
              ＋ 与下一步比对字段
            </button>
          </div>
        </div>
      ))}
      {!pair && steps.length < 4 && (
        <button
          type="button"
          onClick={() =>
            edit((a, b) => {
              a.push({ ...blankStep(), tool: "" });
              b.push({ equal: [] });
            })
          }
        >
          添加前置步骤
        </button>
      )}
    </div>
  );
}
function RuleEditor({
  rule: r,
  update,
  remove,
  online,
}: {
  rule: TrajectoryRule;
  update: (r: TrajectoryRule) => void;
  remove: () => void;
  online: boolean;
}) {
  const patch = (o: Partial<TrajectoryRule>) => update({ ...r, ...o } as TrajectoryRule);
  return (
    <div className="tr-rule">
      <div className="between">
        <strong>{kinds[r.kind]}</strong>
        <button type="button" className="icon" aria-label="删除轨迹规则" onClick={remove}>
          <Trash2 size={15} />
        </button>
      </div>
      <div className="tr-line">
        <label>
          规则 ID
          <input value={r.id} onChange={(e) => patch({ id: e.target.value })} />
        </label>
        <label>
          目标工具
          <input
            value={r.target.tool}
            onChange={(e) => patch({ target: { ...r.target, tool: e.target.value } })}
          />
        </label>
        <label>
          范围
          <select
            value={r.target.on}
            onChange={(e) =>
              patch({ target: { ...r.target, on: e.target.value as "attempt" | "success" } })
            }
          >
            <option value="attempt">所有尝试</option>
            <option value="success">仅成功</option>
          </select>
        </label>
        <label>
          模式
          <select
            aria-label="轨迹模式"
            value={r.mode}
            onChange={(e) =>
              patch({ mode: e.target.value as TrajectoryRule["mode"], critical: false })
            }
          >
            {Object.entries(modeNames)
              .filter(([k]) => online || k !== "risk")
              .map(([k, t]) => (
                <option key={k} value={k}>
                  {t}
                </option>
              ))}
          </select>
        </label>
        {r.mode === "must" && (
          <label className="tr-check">
            <input
              type="checkbox"
              checked={r.critical}
              onChange={(e) => patch({ critical: e.target.checked })}
            />
            严重
          </label>
        )}
      </div>
      {r.target.on === "success" && <small>失败的尝试不会进入该范围。</small>}
      {r.kind === "count" ? (
        <div className="tr-line">
          {(["min", "max"] as const).map((k) => (
            <label key={k}>
              {k === "min" ? "最少" : "最多"}
              <input
                type="number"
                min={0}
                max={1024}
                disabled={k === "min" && !!r.groupBy}
                value={r[k] ?? ""}
                onChange={(e) =>
                  patch({ [k]: e.target.value === "" ? undefined : Number(e.target.value) })
                }
              />
            </label>
          ))}
          <label>
            分组字段（可选）
            <input
              value={r.groupBy ?? ""}
              placeholder="input.order_id"
              onChange={(e) => patch({ min: undefined, groupBy: e.target.value || undefined })}
            />
          </label>
        </div>
      ) : (
        <>
          <label className="tr-check">
            <input
              type="checkbox"
              checked={!!r.when}
              onChange={(e) =>
                patch({
                  when: e.target.checked
                    ? { path: "input.channel", op: "eq", value: "email" }
                    : undefined,
                })
              }
            />
            仅当满足条件时检查
          </label>
          {r.when && conditionForm(r.when, (when) => patch({ when }))}
          {r.kind === "field" && conditionForm(r.condition, (condition) => patch({ condition }))}
          {r.kind === "forbidPair" && (
            <Steps
              pair
              steps={[r.before]}
              edges={[r.edge]}
              edit={(f) => {
                const v = structuredClone(r);
                f([v.before], [v.edge]);
                update(v);
              }}
            />
          )}
          {r.kind === "path" && (
            <>
              {r.alternatives.map((a, i) => (
                <div key={i}>
                  <div className="between">
                    <small>路径 {i + 1} · 最后一步连接目标工具</small>
                    {r.alternatives.length > 1 && (
                      <button
                        type="button"
                        className="link"
                        onClick={() =>
                          patch({ alternatives: r.alternatives.filter((_, j) => i !== j) })
                        }
                      >
                        删除路径
                      </button>
                    )}
                  </div>
                  <Steps
                    steps={a.steps}
                    edges={a.edges}
                    edit={(f) => {
                      const x = structuredClone(r);
                      f(x.alternatives[i].steps, x.alternatives[i].edges);
                      update(x);
                    }}
                  />
                </div>
              ))}
              {r.alternatives.length < 3 && (
                <button
                  type="button"
                  onClick={() =>
                    patch({
                      alternatives: [
                        ...r.alternatives,
                        { steps: [blankStep()], edges: [{ equal: [] }] },
                      ],
                    })
                  }
                >
                  添加替代路径
                </button>
              )}
            </>
          )}
        </>
      )}
      <div className="tr-caption">{describeRule(r)}</div>
    </div>
  );
}
type Preview = { result: TrajectoryResult; calls: CallView[] };
function PreviewForm({ space, p }: { space: string; p: Trajectory }) {
  const [source, setSource] = useState(""),
    [record, setRecord] = useState(""),
    [runs, setRuns] = useState<Workspace["runs"]>([]),
    [index, setIndex] = useState(1),
    [preview, setPreview] = useState<Preview>(),
    [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function run() {
    setBusy(true);
    setError("");
    setPreview(undefined);
    try {
      const body = source
        ? { runId: source, index: index - 1 }
        : {
            record: record
              ? { caseId: "preview", attempt: 1, ms: 0, tokens: 0, cost: 0, ...JSON.parse(record) }
              : sampleRecord(),
          };
      setPreview(
        await request<Preview>(space, "", { type: "previewTrajectory", trajectory: p, ...body }),
      );
    } catch (e) {
      setError(e instanceof SyntaxError ? "请核对 JSON 格式" : (e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="tr-preview">
      <div className="tr-actions">
        <button
          type="button"
          onClick={async () => {
            try {
              const items = (await request<Workspace>(space, "")).runs;
              setRuns(items);
              if (!items.length) setError("暂无历史实验");
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        >
          选择历史实验
        </button>
        {runs.length > 0 && (
          <select
            aria-label="历史实验"
            value={source}
            onChange={(e) => {
              setSource(e.target.value);
              setPreview(undefined);
            }}
          >
            <option value="">使用示例或粘贴记录</option>
            {runs.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} · {r.agent.version}
              </option>
            ))}
          </select>
        )}
      </div>
      {source ? (
        <label>
          执行记录序号（从 1 开始）
          <input
            type="number"
            min={1}
            value={index}
            onChange={(e) => {
              setIndex(Number(e.target.value));
              setPreview(undefined);
            }}
          />
        </label>
      ) : (
        <textarea
          aria-label="脱敏执行记录"
          rows={3}
          placeholder="粘贴单条脱敏 HTTP 返回值，留空使用错分群示例"
          value={record}
          onChange={(e) => {
            setRecord(e.target.value);
            setPreview(undefined);
          }}
        />
      )}
      <button type="button" onClick={run} disabled={busy}>
        单条试算
      </button>
      {error && <p className="error">{error}</p>}
      {preview && <TrajectoryDetail config={p} {...preview} />}
    </div>
  );
}
export function TrajectoryEditor({
  value,
  set,
  space,
  online = false,
  datasets = [],
}: {
  value?: Trajectory;
  set: (v: Trajectory | undefined) => void;
  space: string;
  online?: boolean;
  datasets?: Dataset[];
}) {
  const p: Trajectory = value ?? { version: 1, rules: [], bindings: {} };
  const [open, show] = useState(!!value);
  const [revision, bump] = useState(0);
  const update = (next: Trajectory) => {
    const paths = requiredPaths(next.rules);
    const bindings: Trajectory["bindings"] = {};
    for (const [t, b] of Object.entries(next.bindings)) {
      if (!paths.has(t)) continue;
      const fields = Object.fromEntries(
        Object.entries(b.fields ?? {}).filter(([k]) => paths.get(t)?.has(k)),
      );
      if (b.tool !== t || Object.keys(fields).length) bindings[t] = { tool: b.tool, fields };
    }
    bump((x) => x + 1);
    set(next.rules.length ? { ...next, bindings } : undefined);
  };
  const add = (data: object) => {
    let i = 1;
    while (p.rules.some((r) => r.id === "rule-" + i)) i++;
    const r = trajectoryRuleSchema.parse({
      target: { tool: "create_draft" },
      ...data,
      id: "rule-" + i,
      mode: online ? "hint" : "must",
      critical: false,
    });
    update({ ...p, rules: [...p.rules, r] });
  };
  const sources = datasets.flatMap((d) =>
    d.cases
      .filter((c) => c.trajectory)
      .map((c) => ({ name: d.name + " · " + c.id, p: c.trajectory! })),
  );
  const valid = trajectorySchema.safeParse(p);
  return (
    <section className="tr-editor">
      <div className="between">
        <h3>轨迹约束 {value && " · " + p.rules.length + " 项"}</h3>
        <button type="button" onClick={() => show(!open)}>
          {open ? "收起约束" : value ? "编辑约束" : "添加轨迹约束"}
        </button>
      </div>
      {open && (
        <>
          <p>
            检查真实工具调用及跨步依赖。
            {online
              ? "新规则默认为观察，复制后请重新核对绑定。"
              : "仅在本机判定，缺少必过证据不能放行。"}
          </p>
          {online && sources.length > 0 && (
            <select
              aria-label="从用例复制轨迹约束"
              value=""
              onChange={(e) => {
                if (!e.target.value) return;
                const x = sources[Number(e.target.value) - 1].p;
                update({
                  ...structuredClone(x),
                  clock: false,
                  rules: x.rules.map((r) => ({ ...r, mode: "hint", critical: false })),
                });
              }}
            >
              <option value="">从用例复制并替换轨迹规则…</option>
              {sources.map((x, i) => (
                <option key={i} value={i + 1}>
                  {x.name}
                </option>
              ))}
            </select>
          )}
          {value && online && (
            <label className="tr-check">
              <input
                type="checkbox"
                checked={!!p.clock}
                onChange={(e) => update({ ...p, clock: e.target.checked })}
              />
              已确认工具使用同一可信时钟
            </label>
          )}
          {p.rules.map((r, i) => (
            <RuleEditor
              key={i}
              rule={r}
              online={online}
              update={(v) => update({ ...p, rules: p.rules.map((x, j) => (i === j ? v : x)) })}
              remove={() => update({ ...p, rules: p.rules.filter((_, j) => i !== j) })}
            />
          ))}
          {p.rules.length < 12 && (
            <div className="tr-actions">
              <button type="button" onClick={() => add(draftConstraints.rules[0])}>
                <Plus size={14} />
                操作前校验
              </button>
              <button
                type="button"
                onClick={() =>
                  add({
                    kind: "path",
                    alternatives: [
                      {
                        steps: [{ tool: "resolve_audience" }],
                        edges: [{ equal: [["output.id", "input.audience_id"]] }],
                      },
                    ],
                  })
                }
              >
                参数沿用
              </button>
              <button
                type="button"
                onClick={() =>
                  add({
                    kind: "field",
                    condition: { path: "input.dry_run", op: "eq", value: true },
                  })
                }
              >
                参数约束
              </button>
              <button
                type="button"
                onClick={() => add({ kind: "count", target: { tool: "lookup" }, max: 3 })}
              >
                限制重试
              </button>
              <button type="button" onClick={() => add(draftConstraints.rules[1])}>
                避免重复写入
              </button>
              <button
                type="button"
                onClick={() =>
                  add({
                    kind: "forbidPair",
                    before: {
                      tool: "check_permission",
                      conditions: [{ ...blankCondition(), value: false }],
                    },
                    edge: { equal: [["input.audience_id", "input.audience_id"]] },
                  })
                }
              >
                禁止组合
              </button>
            </div>
          )}
          {value && (
            <>
              <details>
                <summary>工具与字段映射 · 默认同名</summary>
                {[...requiredPaths(p.rules)].map(([t, paths]) => {
                  const b = Object.hasOwn(p.bindings, t) ? p.bindings[t] : { tool: t };
                  const bind = (patch: Partial<typeof b>) =>
                    update({ ...p, bindings: { ...p.bindings, [t]: { ...b, ...patch } } });
                  return (
                    <div key={t} className="tr-rule">
                      <label>
                        {t} 对应工具
                        <input value={b.tool} onChange={(e) => bind({ tool: e.target.value })} />
                      </label>
                      {[...paths].map((path) => (
                        <label key={path}>
                          {path}
                          <input
                            value={b.fields?.[path] ?? path}
                            onChange={(e) =>
                              bind({ fields: { ...b.fields, [path]: e.target.value } })
                            }
                          />
                        </label>
                      ))}
                    </div>
                  );
                })}
              </details>
              {!valid.success && <p className="error">{valid.error.issues[0].message}</p>}
              {!online && valid.success && (
                <details>
                  <summary>本地试算 · 不保存记录</summary>
                  <PreviewForm key={revision} space={space} p={p} />
                </details>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
