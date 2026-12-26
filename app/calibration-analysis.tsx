import { useState } from "react";
import {
  analyze,
  classify,
  labels,
  tags,
  type Assessment,
  type Matrix,
  type Evidence,
} from "../lib/calibration";
import { Modal, pct } from "./shared";
import { useRead, EvidenceView } from "./calibration-ui";
import { Threshold, rates, type AnalysisProps } from "./calibration-threshold";

type Task = AnalysisProps["task"];
const cells = { TP: "正确通过", FN: "误拒", FP: "误放", TN: "正确拒绝" };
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
export function CalibrationAnalysis(props: AnalysisProps) {
  const { task, space } = props;
  const [held, setHeld] = useState(!!task.result?.validation);
  const [line, setLine] = useState(String(task.candidate ?? task.threshold));
  const [flipped, setFlipped] = useState(false);
  const candidate = Number(line);
  const valid = Number.isInteger(candidate) && candidate >= 1 && candidate <= 100;
  const [cell, setCell] = useState<keyof Matrix>();
  const [tag, setTag] = useState("");
  const [detail, inspect] = useState<Assessment>();
  const rows = task.items.filter((r) => r.held === held);
  const a =
    (held ? task.result?.validation : task.result?.tuning) ??
    analyze(rows, task.threshold, valid ? candidate : task.threshold);
  const m = a.before;
  const changes = new Set([...a.toPass, ...a.toFail]);
  const shown = rows.filter(
    (r) =>
      (!cell || classify(r, task.threshold) === cell) &&
      (!tag || tag === r.tag) &&
      (!flipped || changes.has(r.index)),
  );
  function square(key: keyof Matrix) {
    return (
      <button
        className={key === "FP" || key === "FN" ? "ca-error-cell" : "ca-match"}
        aria-pressed={cell === key}
        onClick={() => {
          setFlipped(false);
          setCell(cell === key ? undefined : key);
        }}
      >
        <span>{cells[key]}</span>
        <b>{m[key]}</b>
      </button>
    );
  }
  return (
    <>
      {task.result?.validation && (
        <div className="row">
          {[false, true].map((v) => (
            <button
              key={String(v)}
              aria-pressed={held === v}
              onClick={() => {
                setCell(undefined);
                setFlipped(false);
                setTag("");
                setHeld(v);
              }}
            >
              {v ? "验证组" : "调参组"} · {v ? task.reserve : task.result!.tuning.cases} 个用例
            </button>
          ))}
        </div>
      )}
      <section className="panel padded stack">
        <div className="between">
          <h2>{held ? "验证组" : "调参组"} · 原始判定</h2>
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
          {task.result?.reason === "insufficient"
            ? "未使用预留数据。"
            : task.state === "finalized" && task.reserve
              ? "两组独立统计，结果仅代表本次样本。"
              : task.reserve
                ? "已预留 " + task.reserve + " 个用例，确认及格线后可查看验证结果。"
                : "未预留验证样本，仅在调参样本上试算。"}
        </p>
      </section>
      {task.result?.reason === "insufficient" ? (
        <div className="notice">数据不足，调参组没有明确的人工标注，无法试算或另存。</div>
      ) : (
        <Threshold
          {...props}
          analysis={a}
          line={line}
          setLine={(v) => {
            setLine(v);
            setFlipped(false);
          }}
          valid={valid}
          held={held}
          flipped={flipped}
          toggle={() => {
            setFlipped(!flipped);
            setCell(undefined);
            setTag("");
          }}
        />
      )}
      <section className="panel">
        <div className="panel-head">
          <h2>
            {flipped ? "判定变化" : cell ? cells[cell] : "样本明细"} · {shown.length}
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
          <table className="ca-table">
            <thead>
              <tr>
                {[
                  "用例 / 尝试",
                  "人工结论",
                  "Judge 分数",
                  "生效及格线",
                  "原始判定",
                  "候选判定",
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
                const next = valid ? classify(r, candidate) : undefined;
                return (
                  <tr key={r.index}>
                    <td>
                      <button className="link violet" onClick={() => inspect(r)}>
                        {r.caseId} · {r.attempt}
                      </button>
                    </td>
                    <td data-label="人工结论">{labels[r.label]}</td>
                    <td data-label="Judge 分数">{r.score}</td>
                    <td data-label="生效及格线">
                      {r.override ?? task.threshold}
                      {r.override !== undefined ? "（用例）" : ""}
                    </td>
                    <td
                      data-label="原始判定"
                      className={kind === "FP" || kind === "FN" ? "bad" : ""}
                    >
                      {kind ? cells[kind] : "不计入"}
                    </td>
                    <td data-label="候选判定" className={changes.has(r.index) ? "violet" : ""}>
                      {next ? cells[next] : "—"}
                    </td>
                    <td data-label="人工依据" className="ca-note">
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
