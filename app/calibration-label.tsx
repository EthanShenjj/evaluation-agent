import { useState } from "react";
import { ChevronLeft, ChevronRight, Check, EyeOff } from "lucide-react";
import {
  labels,
  tags,
  type Label,
  type Calibration,
  type Annotation,
  type Evidence,
} from "../lib/calibration";
import { Conflict, request, useRead, EvidenceView } from "./calibration-ui";

type Props = {
  task: Extract<Calibration, { state: "labeling" }>;
  space: string;
  update: (task: Calibration) => void;
  reload: () => void;
};
export function Labeling({ task, space, update, reload }: Props) {
  const { items } = task;
  const [index, select] = useState(() => items.find((t) => !t.label)?.index ?? items[0].index);
  const [pending, filter] = useState(false),
    [busy, setBusy] = useState(false);
  const [error, fail] = useState(""),
    [conflict, setConflict] = useState(false);
  const [latest, setLatest] = useState<Annotation>();
  const left = items.filter((i) => !i.label);
  const list = pending ? left : items;
  const current = items.find((t) => t.index === index)!;
  const pos = list.indexOf(current);
  const done = items.length - left.length;
  const evidence = useRead<Evidence>(
    space,
    "&view=calibrationItem&id=" + task.id + "&index=" + index,
  );
  function move(i: number) {
    select(i);
    fail("");
    setLatest(undefined);
    setConflict(false);
  }
  async function act(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      fail((e as Error).message);
      if (e instanceof Conflict) {
        setConflict(true);
        const next = await request<Calibration>(space, "&view=calibration&id=" + task.id).catch(
          () => null,
        );
        if (next?.state === "labeling") setLatest(next.items.find((r) => r.index === index));
      }
    } finally {
      setBusy(false);
    }
  }
  async function save(label: Label, note: string, tag: string) {
    await act(async () => {
      const saved = await request<{ item: Annotation; revision: number }>(space, "", {
        type: "labelCalibration",
        id: task.id,
        index,
        revision: current.revision,
        taskRevision: task.revision,
        label,
        note,
        tag: tag || undefined,
      });
      const updated = items.map((row) => (row.index === index ? saved.item : row));
      update({ ...task, revision: saved.revision, items: updated });
      const offset = items.indexOf(current) + 1;
      const next = [...updated.slice(offset), ...updated.slice(0, offset)].find((r) => !r.label);
      if (!next) filter(false);
      move(next?.index ?? index);
      window.scrollTo(0, 0);
    });
  }
  async function submit() {
    if (!confirm("提交后将锁定全部人工标注，无法再修改。确认查看分析？")) return;
    await act(async () => {
      const body = { type: "submitCalibration", id: task.id, revision: task.revision };
      const res = await request<{ needsConfirmation?: boolean }>(space, "", body);
      if (res.needsConfirmation) {
        if (
          !confirm("调参组没有明确的人工结论，无法试算。确定以「数据不足」结束？取消可继续核实。")
        )
          return;
        await request(space, "", { ...body, finishInsufficient: true });
      }
      reload();
    });
  }
  return (
    <>
      <section className="panel ca-bar">
        <div className="between">
          <div className="row">
            <b aria-live="polite">
              已标注 {done}/{items.length}
            </b>
            <small>
              剩余 {left.length} · 无法判断 {items.filter((t) => t.label === "unsure").length}
            </small>
          </div>
          <div className="row">
            <button
              disabled={!left.length || busy}
              aria-pressed={pending}
              onClick={() => {
                if (!pending && current.label) move(left[0].index);
                filter(!pending);
              }}
            >
              只看待标注
            </button>
            {!left.length && (
              <button className="primary" onClick={submit} disabled={busy || conflict}>
                提交标注并查看分析
              </button>
            )}
          </div>
        </div>
        <progress aria-label="标注完成度" max={items.length} value={done} />
      </section>
      <div className="ca-columns">
        <section className="panel padded stack">
          <div className="between">
            <select
              aria-label="选择标注样本"
              disabled={busy}
              value={index}
              onChange={(e) => move(+e.target.value)}
            >
              {list.map((t, i) => (
                <option key={t.index} value={t.index}>
                  {i + 1}. {t.caseId} · 第 {t.attempt} 次 · {t.label ? labels[t.label] : "待标注"}
                </option>
              ))}
            </select>
            <div className="row">
              <button
                className="icon"
                aria-label="上一条"
                disabled={busy || pos <= 0}
                onClick={() => move(list[pos - 1].index)}
              >
                <ChevronLeft size={17} />
              </button>
              <small>
                {pos + 1} / {list.length}
              </small>
              <button
                className="icon"
                aria-label="下一条"
                disabled={busy || pos >= list.length - 1}
                onClick={() => move(list[pos + 1].index)}
              >
                <ChevronRight size={17} />
              </button>
            </div>
          </div>
          {evidence.status}
          {evidence.data && <EvidenceView data={evidence.data} />}
        </section>
        <section className="panel padded stack">
          <div className="between">
            <h2>人工判断</h2>
            <small className="row">
              <EyeOff size={14} />
              已隐藏机器评分
            </small>
          </div>
          <div className="ca-dims">
            {task.dimensions.map((d) => (
              <div key={d.name}>
                <b>{d.name}</b>
                <small>权重 {d.weight}</small>
                <p>{d.description}</p>
              </div>
            ))}
          </div>
          <Decision
            key={index + "-" + current.revision}
            item={current}
            busy={busy}
            disabled={conflict || !evidence.data}
            save={save}
            skip={
              left.some((t) => t.index !== index)
                ? () => {
                    const rest = items
                      .slice(items.indexOf(current) + 1)
                      .concat(items.slice(0, items.indexOf(current)));
                    move(rest.find((i) => !i.label)!.index);
                  }
                : undefined
            }
          />
          {error && (
            <div className="error stack" role="alert">
              {error}
              {latest && (
                <p>
                  最新标注　{latest.label ? labels[latest.label] : "待标注"}　{latest.note}
                </p>
              )}
              {conflict && <button onClick={reload}>重新加载任务</button>}
            </div>
          )}
        </section>
      </div>
    </>
  );
}
function Decision({
  item,
  busy,
  disabled,
  save,
  skip,
}: {
  item: Annotation;
  busy: boolean;
  disabled: boolean;
  save: (label: Label, note: string, tag: string) => Promise<void>;
  skip?: () => void;
}) {
  const [label, setLabel] = useState(item.label);
  const [note, setNote] = useState(item.note);
  const [tag, setTag] = useState(item.tag ?? "");
  const required = label !== null && label !== "pass";
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (label) void save(label, note, tag);
      }}
    >
      <h3>按以上标准，这次输出是否合格？</h3>
      <div className="ca-decisions">
        {(Object.keys(labels) as Label[]).map((l) => (
          <button
            key={l}
            type="button"
            aria-pressed={label === l}
            disabled={busy}
            onClick={() => setLabel(l)}
          >
            {labels[l]}
          </button>
        ))}
      </div>
      {required && (
        <label>
          原因标签
          <select value={tag} disabled={busy} onChange={(e) => setTag(e.target.value)}>
            <option value="">可选</option>
            {tags.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </label>
      )}
      <label>
        判断依据{required ? "（必填）" : "（可选）"}
        <textarea
          rows={3}
          disabled={busy}
          maxLength={1000}
          required={required}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="写下具体证据或缺失的信息"
        />
      </label>
      <div className="between">
        <button type="button" onClick={skip} disabled={!skip || busy}>
          稍后处理
        </button>
        <button
          className="primary"
          disabled={disabled || !label || busy || (required && !note.trim())}
        >
          <Check size={16} />
          {skip ? "保存并下一条" : "保存标注"}
        </button>
      </div>
    </form>
  );
}
