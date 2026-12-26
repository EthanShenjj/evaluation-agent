import { useState, useEffect } from "react";
import { ArrowLeft, Plus, ClipboardCheck } from "lucide-react";
import {
  defaultReserve,
  type Calibration,
  type CalibrationPage,
  type Preview,
} from "../lib/calibration";
import type { Summary } from "../lib/engine";
import { Modal, stamp } from "./shared";
import { request, useRead } from "./calibration-ui";
import { Labeling } from "./calibration-label";
import { CalibrationAnalysis } from "./calibration-analysis";

const stages = { labeling: "标注中", analyzing: "分析中", finalized: "已结束" };
type SelectProps = { space: string; open: (id: string) => void };
function Sampling({ space, run, open, close }: { run: Summary; close: () => void } & SelectProps) {
  const [name, setName] = useState((run.name + " · 校准").slice(0, 100));
  const [count, setCount] = useState("");
  const [reserve, setReserve] = useState("");
  const [seed] = useState(() => crypto.getRandomValues(new Uint32Array(1))[0]);
  const [id] = useState(() => crypto.randomUUID());
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const base = "&view=calibrationPreview&id=" + encodeURIComponent(run.id) + "&seed=" + seed;
  type PreviewData = Preview & { active?: string };
  const initial = useRead<PreviewData>(space, base);
  const max = initial.data?.availableCases ?? 0;
  const n = count === "" ? max : Number(count);
  const held = reserve === "" ? defaultReserve(n) : Number(reserve);
  const valid =
    Number.isInteger(n) && n >= 1 && n <= max && Number.isInteger(held) && held >= 0 && held < n;
  const query =
    valid && (n !== max || held !== defaultReserve(max))
      ? base + "&count=" + n + "&reserve=" + held
      : "";
  const adjusted = useRead<PreviewData>(space, query);
  const preview = query ? adjusted.data : initial.data;
  const stats = initial.data;
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (!valid || !preview || busy) return;
        setBusy(true);
        fail("");
        try {
          await request(space, "", {
            type: "createCalibration",
            id,
            runId: run.id,
            name,
            seed,
            count: n,
            reserve: held,
          });
          open(id);
        } catch (e) {
          fail((e as Error).message);
          setBusy(false);
        }
      }}
    >
      <div className="notice">
        {run.agent.name} {run.agent.version} · {run.dataset.name} v{run.dataset.version ?? 1}
        <br />
        {run.rubric?.name} · {run.rubric?.model} · 默认及格线 {run.rubric?.threshold} 分
      </div>
      {initial.status}
      {stats && (
        <>
          <div>
            <h3>
              {stats.total} 次尝试中，可标注 {max} 个用例 · {stats.available} 次尝试
            </h3>
            <p>
              排除　执行异常 {stats.excluded.execution} · 评审缺失或异常 {stats.excluded.judge} ·
              规则失败 {stats.excluded.rules} · 数据异常 {stats.excluded.invalid}
            </p>
          </div>
          {stats.active && (
            <div className="between notice">
              这份报告有未完成的任务
              <button type="button" onClick={() => open(stats.active!)}>
                继续已有任务
              </button>
            </div>
          )}
          {!!max ? (
            <>
              <label>
                任务名称
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                  maxLength={100}
                />
              </label>
              <div className="split">
                <label>
                  抽取用例数
                  <input
                    type="number"
                    min={1}
                    max={max}
                    value={count}
                    placeholder={"全部 " + max}
                    onChange={(e) => {
                      setCount(e.target.value);
                      setReserve("");
                    }}
                  />
                </label>
                <label>
                  预留验证用例数
                  <input
                    type="number"
                    min={0}
                    max={n - 1}
                    placeholder={String(defaultReserve(n))}
                    value={reserve}
                    onChange={(e) => setReserve(e.target.value)}
                  />
                </label>
              </div>
              {adjusted.status}
              {!valid ? (
                <p role="alert">请至少保留一个调参用例，抽样数不能超过可用用例数。</p>
              ) : (
                preview && (
                  <div>
                    <b>需标注 {preview.selected} 次尝试</b>　调参 {n - held} 个用例 · 验证 {held}{" "}
                    个用例
                    <p>
                      同一用例的尝试保留在同一组。{preview.overrides} 次使用独立及格线。
                      {held
                        ? "确认候选及格线后才展示验证结果。"
                        : "未预留验证样本，只能评估调参组。"}
                      全程不调用模型。
                    </p>
                  </div>
                )
              )}
            </>
          ) : (
            <p>没有符合条件的样本，请切换报告或检查执行和评审异常。</p>
          )}
        </>
      )}
      {error && (
        <div role="alert" className="error">
          {error}
        </div>
      )}
      <div className="actions">
        <button type="button" onClick={close}>
          取消
        </button>
        <button className="primary" disabled={busy || !valid || !preview || !name.trim()}>
          创建并开始标注
        </button>
      </div>
    </form>
  );
}
function CalibrationList({
  space,
  open,
  runs,
  source,
}: { runs: Summary[]; source?: string } & SelectProps) {
  const reports = runs.filter((r) => r.rubric && r.mode !== "demo");
  const [selected, select] = useState(source);
  const chosen = reports.find((r) => r.id === selected);
  const [cursors, setCursors] = useState<string[]>([]);
  const page = useRead<CalibrationPage>(
    space,
    "&view=calibrations" + (cursors.length ? "&before=" + cursors.at(-1) : ""),
  );
  const close = () => select(undefined);
  return (
    <section className="panel ca-list">
      <div className="panel-head">
        <div>
          <h2>校准任务</h2>
          <p>用人工判断核对 Judge，找出误放和误拒的回答。</p>
        </div>
        <button
          className="primary"
          disabled={!reports.length}
          onClick={() => select(reports[0].id)}
        >
          <Plus size={16} />
          新建校准任务
        </button>
      </div>
      {page.status}
      {page.data && !page.data.rows.length && (
        <div className="onboard">
          <ClipboardCheck size={28} />
          <h3>{reports.length ? "从一份实验报告开始" : "还没有启用 Judge 的报告"}</h3>
          <p>
            {reports.length
              ? "独立标注后即可查看分歧，试算调整及格线的影响。"
              : "在新建实验时选择真实调用或导入记录，并选择评分标准。模拟执行不调用 Judge。"}
          </p>
        </div>
      )}
      {page.data?.rows.map((t) => (
        <div key={t.id} className="ca-line">
          <div>
            <h3>{t.name}</h3>
            <p>
              {t.report} · {t.rubric}
            </p>
          </div>
          <div>
            <small>
              {stages[t.state]}　{t.done}/{t.total}
            </small>
            <progress aria-label="标注进度" value={t.done} max={t.total} />
          </div>
          <small>更新于 {stamp(t.updated)}</small>
          <button onClick={() => open(t.id)}>
            {t.state === "labeling"
              ? "继续标注"
              : t.state === "analyzing"
                ? "查看分析"
                : "查看结果"}
          </button>
        </div>
      ))}
      {(!!cursors.length || page.data?.before) && (
        <div className="panel-head">
          <button disabled={!cursors.length} onClick={() => setCursors(cursors.slice(0, -1))}>
            上一页
          </button>
          <button
            disabled={!page.data?.before}
            onClick={() => setCursors([...cursors, page.data!.before!])}
          >
            下一页
          </button>
        </div>
      )}
      {chosen && (
        <Modal title="新建校准任务" close={close}>
          <div className="stack">
            <label className="stack">
              来源实验
              <select value={chosen.id} onChange={(e) => select(e.target.value)}>
                {reports.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} · {r.agent.version} · {stamp(r.time)}
                  </option>
                ))}
              </select>
            </label>
            <Sampling key={chosen.id} space={space} run={chosen} close={close} open={open} />
          </div>
        </Modal>
      )}
    </section>
  );
}

export function calibrationHash(space: string) {
  const parts = location.hash.split("/");
  return parts[0] === "#calibration" && parts[1] === space && /^[\da-f-]{36}$/i.test(parts[2])
    ? parts[2]
    : undefined;
}

export function Calibrations({
  space,
  runs,
  source,
  refresh,
  viewRubric,
}: {
  space: string;
  runs: Summary[];
  source: string;
  refresh: () => Promise<void>;
  viewRubric: (id: string) => void;
}) {
  const [id, select] = useState(() => calibrationHash(space));
  const [from, setFrom] = useState(source);
  const query = useRead<Calibration>(space, id ? "&view=calibration&id=" + id : "");
  const task = query.data;
  useEffect(() => {
    if (!id) return;
    const path = location.pathname + location.search;
    history.replaceState(history.state, "", path + "#calibration/" + space + "/" + id);
    return () => {
      history.replaceState(history.state, "", path);
    };
  }, [id, space]);
  function open(next?: string) {
    setFrom("");
    select(next);
    window.scrollTo(0, 0);
  }
  if (!id)
    return <CalibrationList space={space} open={open} source={from || undefined} runs={runs} />;
  return (
    <div className="stack ca">
      <div className="between">
        <button className="link violet" onClick={() => open()}>
          <ArrowLeft size={15} />
          返回校准任务
        </button>
        {task && (
          <small>
            {task.report} · {task.rubric}
          </small>
        )}
      </div>
      {query.status}
      {task && (
        <div className="row">
          <h2>{task.name}</h2>
          <span className="badge">{stages[task.state]}</span>
        </div>
      )}
      {task &&
        (task.state === "labeling" ? (
          <Labeling task={task} space={space} update={query.update} reload={query.reload} />
        ) : (
          <CalibrationAnalysis
            task={task}
            space={space}
            reload={query.reload}
            refresh={refresh}
            viewRubric={viewRubric}
          />
        ))}
    </div>
  );
}
