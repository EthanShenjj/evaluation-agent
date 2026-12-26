import { useState } from "react";
import { type Analysis, type Calibration, type Matrix } from "../lib/calibration";
import { Conflict, request } from "./calibration-ui";
import { pct } from "./shared";

export function rates(m: Matrix) {
  return [
    { name: "一致率", n: m.TP + m.TN, d: m.TP + m.TN + m.FP + m.FN, empty: "没有明确标注" },
    { name: "误放率", n: m.FP, d: m.FP + m.TN, empty: "没有人工不通过样本" },
    { name: "误拒率", n: m.FN, d: m.FN + m.TP, empty: "没有人工通过样本" },
  ];
}
function delta(n: number, decimals = 0) {
  return (n > 0 ? "+" : "") + n.toFixed(decimals);
}
export type AnalysisProps = {
  task: Extract<Calibration, { state: "analyzing" | "finalized" }>;
  space: string;
  refresh: () => Promise<void>;
  reload: () => void;
  viewRubric: (id: string) => void;
};
type Props = AnalysisProps & {
  analysis: Analysis;
  line: string;
  setLine: (line: string) => void;
  valid: boolean;
  flipped: boolean;
  toggle: () => void;
  held: boolean;
};
export function Threshold({
  space,
  task,
  analysis: a,
  line,
  setLine,
  valid,
  flipped,
  toggle,
  reload,
  refresh,
  viewRubric,
  held,
}: Props) {
  const [name, setName] = useState(task.rubric.slice(0, 84) + " · 校准 " + line + " 分");
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [conflict, setConflict] = useState(false);
  const locked = task.state === "finalized";
  const after = rates(a.after);
  async function commit(body: object) {
    if (busy) return;
    setBusy(true);
    fail("");
    try {
      await request(space, "", { ...body, id: task.id, revision: task.revision });
      if (locked) await refresh();
      reload();
    } catch (e) {
      if (e instanceof Conflict) setConflict(true);
      fail((e as Error).message);
      setBusy(false);
    }
  }
  const unchanged = Number(line) === task.threshold;
  return (
    <section className="panel padded stack ca-threshold">
      <div className="between">
        <h2>{locked ? (held ? "验证组对比" : "调参组对比") : "试算默认及格线"}</h2>
        {!locked ? (
          <div className="row">
            <label>
              候选及格线　
              <input
                aria-label="候选及格线"
                type="number"
                min={1}
                max={100}
                value={line}
                disabled={!a.adjustable || busy}
                onChange={(e) => setLine(e.target.value)}
              />
            </label>
            <button disabled={busy || unchanged} onClick={() => setLine(String(task.threshold))}>
              恢复原值
            </button>
          </div>
        ) : (
          <span className="badge">
            {unchanged ? "保留原值" : "已锁定候选"} · {line} 分
          </span>
        )}
      </div>
      {!valid ? (
        <p role="alert" className="error">
          请输入 1–100 的整数。
        </p>
      ) : (
        <>
          <div className="ca-compare">
            {rates(a.before).map(({ name, n, d, empty }, i) => {
              const change = after[i].n - n;
              return (
                <div key={name}>
                  <h3>{name}</h3>
                  {d ? (
                    <>
                      <div>
                        <span>{pct(n, d)}</span> → <strong>{pct(after[i].n, d)}</strong>
                      </div>
                      <small>
                        {n}/{d} → {after[i].n}/{d}　
                        {change
                          ? delta(change) + " 次 · " + delta((100 * change) / d, 1) + " 个百分点"
                          : "无变化"}
                      </small>
                    </>
                  ) : (
                    <p>—　{empty}</p>
                  )}
                </div>
              );
            })}
          </div>
          <div className="between">
            <div>
              <b>
                通过转为拒绝 {a.toFail.length} 次　拒绝转为通过 {a.toPass.length} 次
              </b>
              <p>
                原值 {task.threshold} 分 → {line} 分。{a.valid - a.adjustable}{" "}
                次有效标注有独立及格线，不受调整影响。
              </p>
            </div>
            <button aria-pressed={flipped} onClick={toggle}>
              {flipped ? "显示全部样本" : "只看判定变化"}
            </button>
          </div>
        </>
      )}
      {!a.valid ? (
        <p className="notice">
          {held ? "验证组没有明确标注，无法验证。" : "没有明确标注，无法比较。"}
        </p>
      ) : (
        !a.adjustable && <p className="notice">有效样本都有独立及格线，调整默认值不会改变结果。</p>
      )}
      {!locked ? (
        <div className="between ca-confirm">
          <p>确认后锁定及格线。保留原值也可结束，原实验和计划不变。</p>
          <button
            className="primary"
            disabled={busy || !valid || conflict}
            onClick={() => {
              if (confirm("确认将及格线锁定为 " + line + " 分？本次任务将结束，无法重新调整。"))
                void commit({ type: "finalizeCalibration", candidate: Number(line) });
            }}
          >
            {unchanged ? "保留原值并结束" : task.reserve ? "确认并查看验证结果" : "确认候选并结束"}
          </button>
        </div>
      ) : task.savedId ? (
        <div className="between notice">
          已另存为新评分标准，可在新实验中选用。
          <button onClick={() => viewRubric(task.savedId!)}>查看新标准</button>
        </div>
      ) : (
        task.result?.reason === "candidate" && (
          <form
            className="ca-confirm"
            onSubmit={(e) => {
              e.preventDefault();
              void commit({ type: "saveCalibratedRubric", name });
            }}
          >
            <div className="row">
              <label>
                新标准名称
                <input
                  maxLength={100}
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <button className="primary" disabled={busy || conflict || !name.trim()}>
                另存为新评分标准
              </button>
            </div>
            <p>沿用原模型、维度和权重，只更改默认及格线。无需更换时，可直接返回任务列表。</p>
          </form>
        )
      )}
      {error && (
        <div role="alert" className="error between">
          {error}
          <button onClick={reload}>重新加载任务</button>
        </div>
      )}
    </section>
  );
}
