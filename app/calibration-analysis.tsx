import { useState } from "react";
import {
  analyze,
  classify,
  labels,
  tags,
  type Assessment,
  type Calibration,
  type Matrix,
  type Evidence,
} from "../lib/calibration";
import { Modal, pct } from "./shared";
import { useRead, EvidenceView } from "./calibration-ui";

type Task = Extract<Calibration, { state: "analyzing" | "finalized" }>;
const cells = { TP: "正确通过", FN: "误拒", FP: "误放", TN: "正确拒绝" };
function rates(m: Matrix) {
  return [
    { name: "一致率", n: m.TP + m.TN, d: m.TP + m.TN + m.FP + m.FN, empty: "没有明确标注" },
    { name: "误放率", n: m.FP, d: m.FP + m.TN, empty: "没有人工不通过样本" },
    { name: "误拒率", n: m.FN, d: m.FN + m.TP, empty: "没有人工通过样本" },
  ];
}
function Detail({
  row,
  task,
  space,
  close,
}: {
  row: Assessment;
  task: Task;
  space: string;
  close: () => void;
}) {
  const evidence = useRead<Evidence>(
    space,
    "&view=calibrationItem&id=" + task.id + "&index=" + row.index,
  );
  return (
    <Modal title={row.caseId + " · 第 " + row.attempt + " 次"} close={close} large>
      <div className="stack ca">
        <div className="ca-columns ca-reasons">
          <div>
            <h3>人工 · {labels[row.label]}</h3>
            {row.tag && <b>{row.tag}</b>}
            <p>{row.note || "未填写依据"}</p>
          </div>
          <div>
            <h3>
              Judge · {row.score} 分 / 及格 {row.override ?? task.threshold}
            </h3>
            {evidence.data?.details?.map((d) => (
              <div key={d.name}>
                <b>
                  {d.name} · {d.score}/4
                </b>
                <p>{d.reason}</p>
              </div>
            ))}
          </div>
        </div>
        {evidence.status}
        {evidence.data && <EvidenceView data={evidence.data} />}
      </div>
    </Modal>
  );
}
export function CalibrationAnalysis({ task, space }: { task: Task; space: string }) {
  const [cell, setCell] = useState<keyof Matrix>();
  const [tag, setTag] = useState("");
  const [detail, inspect] = useState<Assessment>();
  const rows = task.items.filter((r) => !r.held);
  const a = analyze(rows, task.threshold, task.threshold);
  const m = a.before;
  const shown = rows.filter(
    (r) => (!cell || classify(r, task.threshold) === cell) && (!tag || tag === r.tag),
  );
  function square(key: keyof Matrix) {
    return (
      <button
        className={key === "FP" || key === "FN" ? "ca-error-cell" : "ca-match"}
        aria-pressed={cell === key}
        onClick={() => setCell(cell === key ? undefined : key)}
      >
        <span>{cells[key]}</span>
        <b>{m[key]}</b>
      </button>
    );
  }
  return (
    <>
      <section className="panel padded stack">
        <div className="between">
          <h2>调参组 · 原始判定</h2>
          <small>
            {a.cases} 个用例　有效标注 {a.valid}/{a.total}（{pct(a.valid, a.total)}）
          </small>
        </div>
        <div className="ca-columns">
          <div className="ca-matrix">
            <span>人工 / Judge</span>
            <b>通过</b>
            <b>不通过</b>
            <b>通过</b>
            {square("TP")}
            {square("FN")}
            <b>不通过</b>
            {square("FP")}
            {square("TN")}
          </div>
          <div className="ca-rates">
            {rates(m).map((r) => (
              <div key={r.name}>
                <span>{r.name}</span>
                <small>{r.d ? r.n + " / " + r.d : r.empty}</small>
                <strong>{pct(r.n, r.d)}</strong>
              </div>
            ))}
          </div>
        </div>
        <p>
          误放率按人工不通过样本计算，误拒率按人工通过样本计算。无法判断的记录不参与比较。
          {task.reviewed > 0 && "入选样本中有 " + task.reviewed + " 条已有历史复核。"}
          {task.reused && "这份报告已用于其他校准任务。"}
          {task.reserve
            ? "已预留 " + task.reserve + " 个用例，确认及格线后可查看验证结果。"
            : "未预留验证样本，仅在调参样本上试算。"}
        </p>
      </section>
      <section className="panel">
        <div className="panel-head">
          <h2>
            {cell ? cells[cell] : "样本明细"} · {shown.length}
          </h2>
          <div className="row">
            <select value={tag} aria-label="筛选原因标签" onChange={(e) => setTag(e.target.value)}>
              <option value="">全部原因</option>
              {tags.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
            {cell && <button onClick={() => setCell(undefined)}>全部判定</button>}
          </div>
        </div>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {[
                  "用例 / 尝试",
                  "人工结论",
                  "Judge 分数",
                  "生效及格线",
                  "判定",
                  "人工依据",
                  "",
                ].map((k) => (
                  <th key={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const kind = classify(r, task.threshold);
                return (
                  <tr key={r.index}>
                    <td>
                      <button className="link violet" onClick={() => inspect(r)}>
                        {r.caseId} · {r.attempt}
                      </button>
                    </td>
                    <td>{labels[r.label]}</td>
                    <td>{r.score}</td>
                    <td>
                      {r.override ?? task.threshold}
                      {r.override !== undefined ? "（用例）" : ""}
                    </td>
                    <td className={kind === "FP" || kind === "FN" ? "bad" : ""}>
                      {kind ? cells[kind] : "不计入"}
                    </td>
                    <td className="ca-note">
                      {r.tag && r.tag + " · "}
                      {r.note || "—"}
                    </td>
                    <td>
                      <button className="link violet" onClick={() => inspect(r)}>
                        查看依据
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!shown.length && <p className="padded">没有符合筛选条件的记录。</p>}
        {detail && (
          <Detail row={detail} task={task} space={space} close={() => inspect(undefined)} />
        )}
      </section>
    </>
  );
}
