import { CollectCases } from "./collect-cases";
import { useState } from "react";
import {
  Database,
  Plus,
  FileSpreadsheet,
  Download,
  Upload,
  Trash2,
  Pencil,
  FileJson,
} from "lucide-react";
import { datasetLabels, type Dataset, type Case, needsJudge } from "../lib/engine";
import { mergeCases } from "../lib/case-fields";
import { Modal, Empty, download, SearchBox, saveExcel } from "./shared";
import { CaseEditor } from "./case-editor";

type Save = (cases: Case[], newName?: string) => Promise<void>;
type Dialog = { kind: "new" | "import" | "settings" } | { kind: "edit" | "delete"; item: Case };
async function exportBook(name: string, cases?: Case[]) {
  const { makeExcel } = await import("../lib/case-excel");
  const bytes = await makeExcel(cases);
  saveExcel(name, bytes);
}
function ImportDialog({
  dataset,
  save,
  close,
}: {
  dataset: Dataset;
  save: Save;
  close: () => void;
}) {
  const [mode, setMode] = useState("append"),
    [name, setName] = useState("");
  const [file, setFile] = useState<Case[]>([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const existing = mode === "new" ? [] : dataset.cases;
  const conflicts = file.filter((c) => existing.some((e) => e.id === c.id));
  const count = existing.length + file.length - conflicts.length;
  const blocked = (mode === "append" && !!conflicts.length) || count > 100;
  async function task(job: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await job();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="导入 Excel"
      close={() => {
        if (!busy) close();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!file.length || blocked || busy) return;
          void task(async () => {
            await save(
              mergeCases(existing, file, mode === "update"),
              mode === "new" ? name.trim() : undefined,
            );
            close();
          });
        }}
      >
        <div className="between">
          <h3>用例工作簿</h3>
          <button
            type="button"
            className="link violet"
            disabled={busy}
            onClick={() => task(() => exportBook("EvalKit-用例模板"))}
          >
            <Download size={15} />
            下载 Excel 模板
          </button>
        </div>
        <p>
          请保留「评测用例」「预期结果」「工具规则」三张表及表头，按用例 ID 关联。仅支持 .xlsx，最大
          4 MiB。
        </p>
        <label className="upload-zone">
          选择 Excel 文件
          <input
            disabled={busy}
            type="file"
            accept=".xlsx"
            onChange={(e) => {
              const f = e.target.files?.[0];
              setFile([]);
              if (!f) return;
              void task(async () => {
                if (!/\.xlsx$/i.test(f.name) || f.size > 4194304)
                  throw Error("请选择 4 MiB 以内的 .xlsx 文件");
                const { parseExcel } = await import("../lib/case-excel");
                setFile(await parseExcel(await f.arrayBuffer()));
              });
            }}
          />
        </label>
        <label>
          导入方式
          <select
            disabled={busy}
            value={mode}
            onChange={(e) => {
              setMode(e.target.value);
              if (file.length) setError("");
            }}
          >
            <option value="append">仅追加到「{dataset.name}」</option>
            <option value="update">按 ID 更新或新增到「{dataset.name}」</option>
            <option value="new">另存为新评测集</option>
          </select>
        </label>
        {mode === "new" && (
          <label>
            新评测集名称
            <input
              required
              value={name}
              maxLength={100}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        )}
        {file.length > 0 && (
          <>
            <div className="notice">
              识别 {file.length} 条 · 新增 {file.length - conflicts.length} 条 · 同 ID{" "}
              {conflicts.length} 条 · 合计 {count} 条
            </div>
            {conflicts.length > 0 && (
              <p className={mode === "append" ? "error" : "notice"}>
                {mode === "append"
                  ? "存在相同 ID，请改为按 ID 更新或另存新集。"
                  : "以下同 ID 用例将整条替换，未列出的用例保持不变。"}{" "}
                {conflicts.map((c) => c.id).join("、")}
              </p>
            )}
            {count > 100 && <p className="error">合并后超出 100 条，请减少用例或另存新集。</p>}
            <details>
              <summary>预览用例</summary>
              {file.map((c) => (
                <p key={c.id}>
                  {c.id}　{c.input}
                </p>
              ))}
            </details>
          </>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" disabled={busy} onClick={close}>
            取消
          </button>
          <button className="primary" disabled={busy || !file.length || blocked}>
            {busy ? "处理中…" : "确认导入"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function Datasets({
  datasets,
  submit,
}: {
  datasets: Dataset[];
  submit: (body: unknown) => Promise<void>;
}) {
  const [selected, select] = useState(datasets[0]?.id),
    [query, search] = useState("");
  const [dialog, show] = useState<Dialog>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [category, filter] = useState("");
  const visible = datasets.filter((d) => !category || (d.category ?? "benchmark") === category);
  const dataset = visible.find((d) => d.id === selected) ?? visible[0];
  if (!dataset) return <Empty text="请先新建评测集" />;
  const cases = dataset.cases;
  const rows = cases.filter((c) =>
    [c.id, c.input, c.reference, ...Object.keys(c.expected), ...c.required, ...c.forbidden]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  function close() {
    show(undefined);
    setError("");
  }
  const save: Save = async (next, newName) => {
    if (newName !== undefined && !newName) throw Error("请填写评测集名称");
    const data = { name: newName ?? dataset.name, category: dataset.category, cases: next };
    await submit(
      newName ? { type: "dataset", data } : { type: "reviseDataset", id: dataset.id, data },
    );
    select("");
    search("");
    setError("");
  };
  async function execute(task: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await task();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="ds-layout">
      <section className="panel ds-list">
        <div className="panel-head">
          <h2>全部评测集</h2>
          <small>{datasets.length}</small>
        </div>
        <div className="type-filter">
          <select
            aria-label="按类型筛选"
            value={category}
            onChange={(e) => {
              filter(e.target.value);
              search("");
            }}
          >
            <option value="">全部类型</option>
            {Object.entries(datasetLabels).map(([v, label]) => (
              <option
                key={v}
                disabled={!datasets.some((d) => (d.category ?? "benchmark") === v)}
                value={v}
              >
                {label}
              </option>
            ))}
          </select>
        </div>
        <div>
          {visible.map((d) => (
            <button
              key={d.id}
              aria-pressed={d.id === dataset.id}
              onClick={() => {
                select(d.id);
                search("");
                setError("");
              }}
            >
              <Database size={16} />
              <span>{d.name}</span>
              <small>{d.cases.length}</small>
            </button>
          ))}
        </div>
      </section>
      <section className="panel ds-main">
        <div className="panel-head">
          <div>
            <div className="row">
              <h2>{dataset.name}</h2>
              <span className="rev">v{dataset.version ?? 1}</span>
            </div>
            <p>
              {datasetLabels[dataset.category ?? "benchmark"]} ·{" "}
              {dataset.autoFailures && dataset.category !== "mistakes" ? "自动收集失败 · " : ""}
              {cases.length} 条用例　·　{cases.filter(needsJudge).length} 条需要 Judge
            </p>
          </div>
          <div className="row">
            <button onClick={() => show({ kind: "import" })}>
              <Upload size={15} />
              导入 Excel
            </button>
            <button
              disabled={busy}
              onClick={() =>
                execute(() => exportBook(dataset.name + "-v" + (dataset.version ?? 1), cases))
              }
            >
              <FileSpreadsheet size={16} />
              导出 Excel
            </button>
            <button
              className="primary"
              disabled={cases.length >= 100}
              onClick={() => show({ kind: "new" })}
            >
              <Plus size={16} />
              新增用例
            </button>
          </div>
        </div>
        <div className="between ds-tools">
          <SearchBox query={query} set={search} />
          <button className="link" onClick={() => show({ kind: "settings" })}>
            类型与收集设置
          </button>
          {dataset.category === "mistakes" && (
            <CollectCases
              category="regression"
              source={dataset.name}
              items={cases}
              datasets={datasets}
              submit={submit}
            />
          )}
          <button className="link" onClick={() => download(cases, dataset.name)}>
            <FileJson size={15} />
            导出 JSON
          </button>
        </div>
        {!dialog && error && <p className="error">{error}</p>}
        {!rows.length ? (
          <Empty text={cases.length ? "未找到匹配的用例" : "暂无用例，请新增用例或导入 Excel"} />
        ) : (
          <div className="scroll">
            <table className="cases">
              <thead>
                <tr>
                  {["用例 ID", "用户输入", "预期字段", "评分规则", "操作"].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <button
                        className="link violet"
                        onClick={() => show({ kind: "edit", item: c })}
                      >
                        {c.id}
                      </button>
                    </td>
                    <td>{c.input}</td>
                    <td>{Object.keys(c.expected).length || "—"}</td>
                    <td>
                      <div className="marks">
                        {!!Object.keys(c.expected).length && <span>字段</span>}
                        {!!(c.required.length + c.forbidden.length) && <span>工具</span>}
                        {(c.reference || needsJudge(c)) && (
                          <span>
                            {needsJudge(c) ? "Judge" : "参考"}
                            {c.judgeThreshold ? " ≥ " + c.judgeThreshold : ""}
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <div className="row">
                        <button
                          className="icon"
                          aria-label={"编辑 " + c.id}
                          title="编辑用例"
                          onClick={() => show({ kind: "edit", item: c })}
                        >
                          <Pencil size={15} />
                        </button>
                        <button
                          className="icon remove"
                          aria-label={"删除 " + c.id}
                          title="删除用例"
                          onClick={() => {
                            setError("");
                            show({ kind: "delete", item: c });
                          }}
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="ds-footer">
          显示 {rows.length} / {cases.length} 条　·　保存修改会创建新版本，历史报告保留原用例。
        </div>
      </section>
      {(dialog?.kind === "new" || dialog?.kind === "edit") && (
        <CaseEditor
          cases={cases}
          item={dialog.kind === "edit" ? dialog.item : undefined}
          save={save}
          close={close}
        />
      )}
      {dialog?.kind === "settings" && (
        <Modal title="类型与收集设置" close={close}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const fields = new FormData(e.currentTarget);
              const category = fields.get("category");
              void execute(async () => {
                await submit({
                  type: "reviseDataset",
                  id: dataset.id,
                  data: {
                    name: dataset.name,
                    cases,
                    category,
                    autoFailures: category !== "mistakes" && fields.has("autoFailures"),
                  },
                });
                close();
              });
            }}
          >
            <label>
              评测集类型
              <select name="category" defaultValue={dataset.category ?? "benchmark"}>
                {Object.entries(datasetLabels).map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="auto-fail">
              <input type="checkbox" name="autoFailures" defaultChecked={dataset.autoFailures} />
              自动收集失败用例到错题集（错题集自身除外）
            </label>
            <p>保存后生成新版本。新版本按用例 ID 去重收集，已有执行计划继续使用旧版本。</p>
            {error && <p className="error">{error}</p>}
            <button className="primary" disabled={busy}>
              保存设置
            </button>
          </form>
        </Modal>
      )}
      {dialog?.kind === "import" && <ImportDialog dataset={dataset} save={save} close={close} />}
      {dialog?.kind === "delete" && (
        <Modal
          title="删除用例"
          close={() => {
            if (!busy) close();
          }}
        >
          <div className="stack">
            <h3>
              确定从「{dataset.name}」删除 {dialog.item.id} 吗？
            </h3>
            <p className="notice">{dialog.item.input}</p>
            <p>
              历史报告不受影响。
              {cases.length === 1 ? "删除后评测集为空，添加新用例后才能运行。" : ""}
            </p>
            {error && (
              <p role="alert" className="error">
                {error}
              </p>
            )}
            <div className="actions">
              <button disabled={busy} onClick={close}>
                取消
              </button>
              <button
                className="danger"
                disabled={busy}
                onClick={() =>
                  execute(async () => {
                    await save(cases.filter((c) => c !== dialog.item));
                    close();
                  })
                }
              >
                确认删除
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
