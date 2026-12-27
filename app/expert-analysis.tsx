import { useState } from "react";
import { Download } from "lucide-react";
import type { Run, Workspace } from "../lib/engine";
import { verdictName, type Analysis, type TaskHead, type Verdict } from "../lib/expert";
import { useRead, request } from "./requests";
import { Votes } from "./expert-desk";
import { download, pct } from "./shared";

type Rates = Analysis["metrics"]["overall"];
function fraction(n: number, d: number) {
  return (
    <>
      {pct(n, d)}{" "}
      <small>
        ({n}/{d})
      </small>
    </>
  );
}
function Matrix({ lines }: { lines: [string, Rates][] }) {
  return (
    <div className="ex-scroll">
      <table>
        <thead>
          <tr>
            {["评估项", "人人一致率", "人机一致率", "误放率", "误拒率", "专家未知", "机器未知"].map(
              (s) => (
                <th key={s}>{s}</th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {lines.map(([label, x], i) => (
            <tr key={i}>
              <td>{label}</td>
              <td>{fraction(x.agree, x.pairs)}</td>
              <td>{fraction(x.bothPass + x.bothFail, x.known)}</td>
              <td>{fraction(x.falsePass, x.falsePass + x.bothFail)}</td>
              <td>{fraction(x.falseFail, x.falseFail + x.bothPass)}</td>
              <td>{x.humanUnknown}</td>
              <td>{x.machineUnknown}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function mark(v: Verdict) {
  return <span className={"ex-mark " + v}>{verdictName[v]}</span>;
}
export function ExpertAnalysis({
  space,
  task,
  work,
  open,
  refresh,
  replay,
}: {
  space: string;
  task: TaskHead;
  work: Workspace;
  open: (id: string, index?: number) => void;
  refresh: () => void;
  replay: (run: Run) => void;
}) {
  const [name, rename] = useState(""),
    [compare, select] = useState(""),
    [filter, show] = useState("全部"),
    [page, go] = useState(0),
    [error, fail] = useState(""),
    [busy, lock] = useState(false);
  const query = "&view=expertAnalysis&id=" + task.id;
  const { data, status } = useRead<Analysis>(space, query);
  const result = useRead<Analysis>(
    space,
    compare ? query + "&compare=" + encodeURIComponent(compare) : "",
  );
  const match = result.data?.comparison;
  async function regrade() {
    lock(true);
    fail("");
    try {
      replay(await request<Run>(space, "&id=" + encodeURIComponent(task.runId)));
    } catch (e) {
      fail((e as Error).message);
    } finally {
      lock(false);
    }
  }
  async function freeze() {
    lock(true);
    fail("");
    try {
      await request(space, "", { type: "expertFreeze", id: task.id, name });
      refresh();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      lock(false);
    }
  }
  if (!data) return status;
  const { rows, metrics: m, standard: s } = data;
  const original = work.runs.find((r) => r.id === task.runId);
  const available = work.runs.filter(
    (r) => r.id !== task.runId && r.dataset.id === original?.dataset.id && r.k === original.k,
  );
  const visible = rows.filter((r) => {
    if (filter === "争议") return !!r.ruling;
    if (filter === "误放") return r.machine === "pass" && r.human === "fail";
    if (filter === "误拒") return r.machine === "fail" && r.human === "pass";
    if (filter === "无法判断") return r.human === "unknown" || r.machine === "unknown";
    if (filter === "未通过") return r.final === "fail";
    return true;
  });
  const size = 20;
  return (
    <div className="ex-stack">
      <section className="panel padded ex-stack">
        <div className="between">
          <h2>
            {task.name} · {task.mode === "mixed" ? "混合评测" : "专家评测"}
          </h2>
          <button
            onClick={() => download({ ...data, task, comparison: match }, "专家评测-" + task.name)}
          >
            <Download size={15} />
            导出评测结果
          </button>
        </div>
        <p>
          {s.name} v{s.version}　/　{data.source}　/　
          {task.sample === "all" ? "全量" : task.sample === "risk" ? "失败优先抽样" : "随机抽样"}
          {task.sample !== "all" && "，仅反映抽样部分"}
        </p>
        <div className="ex-stats">
          {[
            ["已评样本", m.total],
            ["最终通过率", pct(m.passed, m.total)],
            ["争议样本", m.disputes],
            ["结论待定", m.undecided],
          ].map(([k, v]) => (
            <div key={k}>
              <small>{k}</small>
              <strong>{v}</strong>
            </div>
          ))}
        </div>
        <Matrix
          lines={[
            ["整体", m.overall],
            ...s.dimensions.map((d, i): [string, Rates] => [d.title, m.dimensions[i]]),
          ]}
        />
        <details>
          <summary>指标口径与评分标准</summary>
          <p>
            人人一致率按仲裁前两两配对统计。人机一致率以最终专家结论为准。误放率是专家未通过中机器判通过的比例，误拒率是专家通过中机器判未通过的比例。任一方无法判断的配对不进入分母，分母为零时显示
            —。未映射的机器维度记为未知。
          </p>
          <p>
            必过项任一失败即失败，全部通过才通过。混合评测还要求自动评测通过。最终通过率以全部已评样本为分母。
          </p>
          {s.dimensions.map((d) => (
            <p key={d.title}>
              {d.title} · {d.required ? "必过" : "诊断"} · {d.guide}
            </p>
          ))}
        </details>
      </section>
      <section className="panel padded ex-stack">
        {task.setName ? (
          <>
            <div className="between">
              <h2>校准集 · {task.setName}</h2>
              <button disabled={busy} onClick={regrade}>
                用原执行记录重评
              </button>
            </div>
            {error && <div className="error">{error}</div>}
            <p>
              对比只读取同一评测集版本、重复次数、输出与轨迹相同的样本，不调用模型。需要新评分时，可用整份报告的原始记录创建导入实验，完成后回来选择新报告。
            </p>
            <label>
              对比评分报告
              <select value={compare} onChange={(e) => select(e.target.value)}>
                <option value="">
                  {available.length ? "选择另一份报告" : "暂无同评测集版本与重复次数的报告"}
                </option>
                {available.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} · {r.rubric?.name || "规则检查"} · {r.id.slice(0, 8)}
                  </option>
                ))}
              </select>
            </label>
            {compare && result.status}
            {match && (
              <>
                <p>
                  匹配 {match.before.total} 条，排除 {match.excluded} 条。对比报告为 {match.source}
                  {task.mode === "mixed" && (
                    <>
                      。匹配样本的混合通过率为 {pct(match.before.passed, match.before.total)} →{" "}
                      {pct(match.after.passed, match.after.total)}
                    </>
                  )}
                </p>
                <Matrix
                  lines={[
                    ["基准", match.before.overall],
                    ["对比", match.after.overall],
                    ...s.dimensions.flatMap((d, i): [string, Rates][] => [
                      [d.title + " · 基准", match.before.dimensions[i]],
                      [d.title + " · 对比", match.after.dimensions[i]],
                    ]),
                  ]}
                />
              </>
            )}
          </>
        ) : (
          <>
            <h2>保存为校准集</h2>
            <p>固定本次样本、专家标准和最终标签，用于比较评分器。保存后不可覆盖。</p>
            <form
              className="ex-add"
              onSubmit={(e) => {
                e.preventDefault();
                void freeze();
              }}
            >
              <input
                aria-label="校准集名称"
                required
                maxLength={80}
                placeholder="校准集名称"
                value={name}
                onChange={(e) => rename(e.target.value)}
              />
              <button disabled={busy || !name.trim()}>保存校准集</button>
            </form>
            {error && <div className="error">{error}</div>}
          </>
        )}
      </section>
      <section className="panel padded ex-stack">
        <div className="between">
          <h2>样本明细 · {visible.length}</h2>
          <select
            aria-label="筛选样本"
            value={filter}
            onChange={(e) => {
              show(e.target.value);
              go(0);
            }}
          >
            {["全部", "争议", "误放", "误拒", "无法判断", "未通过"].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </div>
        {visible.slice(page * size, (page + 1) * size).map((r) => (
          <details key={r.idx} className="ex-box">
            <summary>
              <b>
                {r.caseId} · 第 {r.attempt} 次
              </b>
              　{r.ruling && "已仲裁　"}专家 {mark(r.human)}　机器 {mark(r.machine)}　最终{" "}
              {mark(r.final)}
            </summary>
            <div className="ex-stack">
              {s.dimensions.map((d, i) => (
                <div key={d.title}>
                  {i + 1}. {d.title}　专家 {mark(r.labels[i])}　机器 {mark(r.automatic[i])}
                </div>
              ))}
              <Votes votes={r.votes} />
              {r.ruling && <p className="ex-note">仲裁依据　{r.ruling.note}</p>}
              <button onClick={() => open(task.runId, r.idx)}>查看原始执行链路</button>
            </div>
          </details>
        ))}
        {visible.length > size && (
          <div className="row">
            <button disabled={!page} onClick={() => go(page - 1)}>
              上一页
            </button>
            {page + 1} / {Math.ceil(visible.length / size)}
            <button disabled={(page + 1) * size >= visible.length} onClick={() => go(page + 1)}>
              下一页
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
