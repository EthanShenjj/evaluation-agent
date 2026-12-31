import { useState } from "react";
import { datasetLabels, type Case, type Dataset } from "../lib/engine";
import { Modal } from "./shared";

export type CollectionProps = {
  datasets: Dataset[];
  submit: (body: unknown) => Promise<void>;
};
export function CollectCases({
  datasets,
  submit,
  items,
  category,
  source,
}: CollectionProps & {
  items: Case[];
  category: "mistakes" | "regression";
  source: string;
}) {
  const [open, show] = useState(false),
    [error, setError] = useState(""),
    [saved, notify] = useState("");
  const [busy, saving] = useState(false),
    [selected, select] = useState<string[]>([]);
  const [id, target] = useState("");
  const choices = datasets.filter((d) => d.category === category);
  const dataset = choices.find((d) => d.id === id);
  const match = items.filter((c) => selected.includes(c.id));
  const conflict = match.filter((c) => dataset?.cases.some((x) => x.id === c.id));
  const label = datasetLabels[category];
  const title = category === "mistakes" ? "失败加入错题集" : "加入回归集";
  if (!items.length) return null;
  return (
    <>
      <button
        onClick={() => {
          select(items.map((c) => c.id));
          target(choices[0]?.id ?? "");
          setError("");
          notify("");
          show(true);
        }}
      >
        {title}
      </button>
      {saved && (
        <small role="status" className="good">
          {saved}
        </small>
      )}
      {open && (
        <Modal
          title={title}
          close={() => {
            if (!busy) show(false);
          }}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const name =
                dataset?.name ?? String(new FormData(e.currentTarget).get("name")).trim();
              saving(true);
              setError("");
              try {
                const data = { name, category, cases: [...(dataset?.cases ?? []), ...match] };
                await submit(
                  dataset
                    ? { type: "reviseDataset", id: dataset.id, data }
                    : { type: "dataset", data },
                );
                notify("已加入「" + name + "」");
                show(false);
              } catch (e) {
                setError((e as Error).message);
              } finally {
                saving(false);
              }
            }}
          >
            <label>
              目标{label}
              <select value={id} onChange={(e) => target(e.target.value)}>
                <option value="">新建{label}</option>
                {choices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name} · {d.cases.length}/100
                  </option>
                ))}
              </select>
            </label>
            {!dataset && (
              <label>
                新{label}名称
                <input
                  name="name"
                  required
                  maxLength={100}
                  defaultValue={(source + " · " + label).slice(0, 100)}
                />
              </label>
            )}
            <div className="between">
              <b>
                已选 {match.length} / {items.length} 条
              </b>
              <button
                className="link"
                type="button"
                onClick={() => select(selected.length ? [] : items.map((c) => c.id))}
              >
                {selected.length ? "清空" : "全选"}
              </button>
            </div>
            <div className="collect-list">
              {items.map((c) => (
                <label key={c.id} className="auto-fail">
                  <input
                    type="checkbox"
                    checked={selected.includes(c.id)}
                    onChange={(e) =>
                      select(
                        e.target.checked ? [...selected, c.id] : selected.filter((v) => v !== c.id),
                      )
                    }
                  />
                  <b>{c.id}</b>
                  {c.input.slice(0, 65)}
                </label>
              ))}
            </div>
            <p>保留原始输入、预期和评分规则。多次失败仅收录一次。</p>
            {!!conflict.length && (
              <p className="error">
                目标已存在 {conflict.map((c) => c.id).join("、")}，请取消勾选或新建集合。
              </p>
            )}
            {error && <p className="error">{error}</p>}
            <button
              className="primary"
              disabled={
                busy ||
                !match.length ||
                !!conflict.length ||
                match.length + (dataset?.cases.length ?? 0) > 100
              }
            >
              确认加入{label}
            </button>
          </form>
        </Modal>
      )}
    </>
  );
}
