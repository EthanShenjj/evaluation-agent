import { useState, type FormEvent } from "react";
import { Plus, Trash2, X } from "lucide-react";
import {
  allowedOps,
  comparisons,
  scalarTypes,
  type Operator,
  type Case,
  type ValueType,
} from "../lib/engine";
import { buildCase, fieldsOf, type FieldRow } from "../lib/case-fields";
import { Modal } from "./shared";

type Props = {
  initialInput?: string;
  cases: Case[];
  item?: Case;
  close: () => void;
  save: (cases: Case[]) => Promise<void>;
};
function ToolList({
  title,
  tools,
  set,
}: {
  title: string;
  tools: string[];
  set: (tools: string[]) => void;
}) {
  return (
    <div className="tool-list">
      <div className="between">
        <b>{title}</b>
        <button
          className="link violet"
          type="button"
          disabled={tools.length >= 30}
          onClick={() => set([...tools, ""])}
        >
          <Plus size={14} />
          添加{title}
        </button>
      </div>
      {tools.map((tool, i) => (
        <div className="row" key={i}>
          <input
            required
            aria-label={title + " " + (i + 1)}
            placeholder="工具名称"
            maxLength={100}
            value={tool}
            onChange={(e) => set(tools.map((v, j) => (j === i ? e.target.value : v)))}
          />
          <button
            type="button"
            aria-label={"移除" + title + " " + (i + 1)}
            className="icon"
            onClick={() => set(tools.filter((_, j) => j !== i))}
          >
            <X size={15} />
          </button>
        </div>
      ))}
    </div>
  );
}
function nextId(cases: Case[]) {
  let n = 1;
  while (cases.some((c) => c.id === "CASE-" + String(n).padStart(3, "0"))) n++;
  return "CASE-" + String(n).padStart(3, "0");
}
export function CaseEditor({ initialInput, cases, item, close, save }: Props) {
  const [fields, setFields] = useState<FieldRow[]>(() => (item ? fieldsOf(item) : []));
  const [required, setRequired] = useState(item?.required ?? []),
    [forbidden, setForbidden] = useState(item?.forbidden ?? []);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  function change(i: number, patch: Partial<FieldRow>) {
    setFields(
      fields.map((f, j) => {
        if (i !== j) return f;
        const next = { ...f, ...patch };
        if (!allowedOps(next.key, next.type).includes(next.op)) next.op = "eq";
        return next;
      }),
    );
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget),
      get = (k: string) => String(form.get(k) ?? "").trim();
    setError("");
    setBusy(true);
    try {
      const entry = buildCase(
        {
          id: get("caseId"),
          input: get("input"),
          required,
          forbidden,
          ...(get("reference") ? { reference: get("reference") } : {}),
          ...(get("threshold") ? { judgeThreshold: Number(get("threshold")) } : {}),
        },
        fields,
      );
      if (cases.some((c) => c !== item && c.id === entry.id))
        throw Error("该用例 ID 已存在，请使用其他 ID");
      if (item?.origin) entry.origin = item.origin;
      await save(item ? cases.map((c) => (c === item ? entry : c)) : [...cases, entry]);
      close();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={item ? "编辑用例" : "新增用例"}
      close={() => {
        if (!busy) close();
      }}
      large
    >
      <form className="case-form" onSubmit={submit}>
        <label>
          用例 ID
          <input name="caseId" required maxLength={100} defaultValue={item?.id ?? nextId(cases)} />
        </label>
        {item?.origin && (
          <small className="trace-note">
            来源　
            {item.origin.traceId
              ? item.origin.traceId + " / " + item.origin.spanId
              : "报告 " + item.origin.runId}
          </small>
        )}
        <label>
          用户输入
          <textarea
            name="input"
            required
            maxLength={4000}
            defaultValue={item?.input ?? initialInput}
            rows={3}
            placeholder="输入交给 Agent 的任务描述"
          />
        </label>
        <section className="case-section">
          <div className="between">
            <h3>预期结果与评分规则</h3>
            <button
              type="button"
              onClick={() =>
                setFields([...fields, { key: "", type: "string", op: "eq", value: "" }])
              }
            >
              <Plus size={15} />
              添加字段
            </button>
          </div>
          <p>每项都须通过。状态 status 和发送量 send_count 固定为等于。</p>
          {fields.map((f, i) => (
            <div className="field-line" key={i}>
              <label>
                字段名
                <input
                  value={f.key}
                  required
                  maxLength={100}
                  placeholder="如 wait_hours"
                  onChange={(e) => change(i, { key: e.target.value })}
                />
              </label>
              <label>
                值类型
                <select
                  value={f.type}
                  onChange={(e) => {
                    const type = e.target.value as ValueType;
                    change(i, {
                      type,
                      value: type === "boolean" ? "true" : type === "null" ? "" : f.value,
                    });
                  }}
                >
                  {Object.entries(scalarTypes).map(([key, label]) => (
                    <option value={key} key={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                比较方式
                <select
                  value={f.op}
                  onChange={(e) => change(i, { op: e.target.value as Operator })}
                >
                  {allowedOps(f.key, f.type).map((op) => (
                    <option value={op} key={op}>
                      {comparisons[op]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                预期值
                {f.type === "boolean" ? (
                  <select value={f.value} onChange={(e) => change(i, { value: e.target.value })}>
                    <option>true</option>
                    <option>false</option>
                  </select>
                ) : f.type === "string" ? (
                  <textarea
                    rows={1}
                    maxLength={32000}
                    placeholder="文本"
                    value={f.value}
                    onChange={(e) => change(i, { value: e.target.value })}
                  />
                ) : (
                  <input
                    type={f.type === "number" ? "number" : "text"}
                    step="any"
                    required={f.type === "number"}
                    disabled={f.type === "null"}
                    value={f.type === "null" ? "null" : f.value}
                    onChange={(e) => change(i, { value: e.target.value })}
                  />
                )}
              </label>
              <button
                type="button"
                className="icon"
                aria-label={"移除字段 " + (i + 1)}
                onClick={() => setFields(fields.filter((_, j) => j !== i))}
              >
                <Trash2 size={16} />
              </button>
            </div>
          ))}
        </section>
        <section className="case-section">
          <h3>工具调用</h3>
          <p>必需工具至少成功一次，禁用工具不得出现在轨迹中。</p>
          <div className="tool-grid">
            <ToolList title="必需工具" tools={required} set={setRequired} />
            <ToolList title="禁用工具" tools={forbidden} set={setForbidden} />
          </div>
        </section>
        <section className="case-section">
          <h3>LLM Judge</h3>
          <p>没有预期字段时必须填写参考标准。无预期字段或指定及格线时，实验需启用 Judge。</p>
          <div className="judge-fields">
            <label>
              参考标准
              <textarea
                rows={3}
                name="reference"
                required={!fields.length}
                defaultValue={item?.reference}
                maxLength={8000}
                placeholder="例如，语气温和，不虚构活动或奖励"
              />
            </label>
            <label>
              用例及格线
              <input
                type="number"
                min={1}
                max={100}
                name="threshold"
                placeholder="沿用实验设置"
                defaultValue={item?.judgeThreshold}
              />
            </label>
          </div>
        </section>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" disabled={busy} onClick={close}>
            取消
          </button>
          <button className="primary" disabled={busy}>
            {busy ? "保存中…" : "保存用例"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
