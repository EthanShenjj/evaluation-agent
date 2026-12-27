import { useEffect, useState, useRef } from "react";
import { ArrowRight, ShieldCheck, RefreshCw } from "lucide-react";
import { Modal } from "./shared";
import { TrajectoryEditor } from "./trajectory-editor";
import { describeRule } from "../lib/trajectory";
import { CaseRules } from "./case-editor";
import { request, useRead } from "./requests";
import type { TraceDetail } from "../lib/traces";
import { categories, risks, findDuplicates, validInput } from "../lib/issue";
import { assertClean, sanitizeText } from "../lib/issue-redaction";
import { buildCase, fieldsOf } from "../lib/case-fields";
import { needsJudge, type Case, type Dataset } from "../lib/engine";
import type { Issue, IssueForm, Preview, Refs } from "../lib/issues";
export type Start = {
  traceId: string;
  spanId: string;
  mark?: boolean;
  quality?: { id: string; category: Issue["category"]; high: boolean; description: string };
  old?: Issue;
};
type Props = {
  space: string;
  start: Start;
  datasets: Dataset[];
  close: () => void;
  saved: (r: Refs) => void;
  refresh: () => void;
};
export function CaseSummary({ item: c }: { item: Case }) {
  return (
    <div className="is-summary">
      <b>{c.id}</b>　{c.input}
      <div className="marks">
        {fieldsOf(c).map((f) => (
          <span key={f.key}>
            {f.key}{" "}
            {{ eq: "=", neq: "≠", contains: "包含", gt: ">", gte: "≥", lt: "<", lte: "≤" }[f.op]}{" "}
            {JSON.stringify(c.expected[f.key])}
          </span>
        ))}
        {c.trajectory?.rules.map((r) => (
          <span key={r.id}>轨迹 · {describeRule(r)}</span>
        ))}
        {c.required.map((t) => (
          <span key={t}>必需 {t}</span>
        ))}
        {c.forbidden.map((t) => (
          <span key={t} className="bad">
            禁用 {t}
          </span>
        ))}
      </div>
      {c.reference && <div>参考 · {c.reference}</div>}
      {needsJudge(c) && <small>需要 Judge · {c.judgeThreshold ?? "沿用标准"}</small>}
    </div>
  );
}
function Evidence({ space, start }: { space: string; start: Start }) {
  const [expanded, expand] = useState(false);
  const trace = useRead<TraceDetail>(space, expanded ? "&view=traces&id=" + start.traceId : "");
  const spans = trace.data?.spans.filter((s) => s.spanId === start.spanId || !s.parentSpanId);
  return (
    <details onToggle={(e) => expand(e.currentTarget.open)}>
      <summary>查看实际输出与异常</summary>
      {trace.status}
      {expanded &&
        spans?.map((s) => (
          <div key={s.spanId}>
            <small>
              {s.name} · {s.status}
            </small>
            <pre>
              {s.output == null ? "未采集" : JSON.stringify(s.output, null, 2)}
              {s.error && "\n" + s.error}
            </pre>
          </div>
        ))}
    </details>
  );
}
export function IssueEditor({ space, start, datasets, saved, close, refresh }: Props) {
  const { traceId, spanId, old } = start;
  const [page, step] = useState(0),
    [src, source] = useState<Preview>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const [category, choose] = useState<Issue["category"]>(
      old?.category ?? start.quality?.category ?? "业务结果",
    ),
    [severity, risk] = useState<Issue["severity"]>(
      old?.severity ?? (start.quality?.high ? "高" : "中"),
    ),
    [description, describe] = useState(old?.description ?? start.quality?.description ?? "");
  const [data, set] = useState<IssueForm>(
    () =>
      old?.draft ?? {
        id: "INC-" + traceId.slice(-6).toUpperCase(),
        input: "",
        fields: [],
        required: [],
        forbidden: [],
        reference: "",
        threshold: "",
      },
  );
  const [dsId, target] = useState(datasets[0]?.id ?? ""),
    [mode, select] = useState<"append" | "link" | "create">("append"),
    [name, rename] = useState(""),
    [link, associate] = useState("");
  const [reason, explain] = useState(""),
    [confirmed, confirm] = useState(false),
    [checked, review] = useState(false),
    [diff, accept] = useState(false);
  const last = useRef({ body: "", id: "" }),
    dirty = useRef(false);
  function patch(v: Partial<IssueForm>) {
    dirty.current = true;
    confirm(false);
    set({ ...data, ...v });
    accept(false);
    review(false);
  }
  const ds = datasets.find((x) => x.id === dsId),
    item = ds?.cases.find((x) => x.id === link);
  const [copied, setCopied] = useState<string>();
  const [candidate, preview] = useState<Case>();
  const matches = candidate && ds && mode !== "create" ? findDuplicates(candidate, ds.cases) : [];
  function move(n: number) {
    step(n);
    fail("");
    confirm(false);
    review(false);
    document.querySelector("dialog")?.scrollTo(0, 0);
  }
  function read() {
    fail("");
    confirm(false);
    review(false);
    request<Preview>(space, "", {
      type: "previewIssueCase",
      traceId,
      spanId,
      issueId: old?.id,
      qualityId: start.quality?.id,
    })
      .then(source)
      .catch((e) => fail(e.message));
  }
  useEffect(() => {
    read();
    function guard(e: BeforeUnloadEvent) {
      if (dirty.current) e.preventDefault();
    }
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, []);
  function leave() {
    if (!busy && (!dirty.current || window.confirm("尚未保存更改，确定离开？"))) close();
  }
  function next() {
    try {
      if (!description.trim()) throw Error("请简要说明观察到的问题");
      assertClean({ description });
      if (page === 1 && mode !== "link") {
        const c = buildCase(
          {
            id: data.id,
            input: data.input,
            required: data.required,
            forbidden: data.forbidden,
            ...(data.trajectory ? { trajectory: data.trajectory } : {}),
            reference: data.reference.trim() || undefined,
            judgeThreshold: data.threshold ? Number(data.threshold) : undefined,
          },
          data.fields,
        );
        assertClean(c);
        if (!validInput(c.input)) throw Error("请填写可以独立执行的任务");
        preview(c);
      } else if (page === 1) preview(undefined);
      move(page + 1);
    } catch (e) {
      fail((e as Error).message);
    }
  }
  async function save(draft: boolean) {
    if (!src || busy) return;
    wait(true);
    fail("");
    try {
      if (!description.trim() || !confirmed) throw Error("请填写问题说明并确认脱敏");
      const common = {
        qualityId: start.quality?.id ?? copied,
        id: old?.id,
        revision: old?.revision,
        category,
        severity,
        traceId,
        spanId,
        description,
        stamp: src.stamp,
        confirmed,
      };
      const to =
        mode === "create"
          ? { kind: mode, name, item: candidate }
          : mode === "link"
            ? { kind: mode, datasetId: dsId, caseId: link }
            : { kind: mode, datasetId: dsId, item: candidate, acceptDifference: diff };
      if (!draft && (!checked || !(mode === "link" ? item : candidate)))
        throw Error("请选择用例并确认正确预期");
      if (!draft && src.manual && !reason.trim()) throw Error("请说明手工重建的依据");
      const body = draft
        ? { ...common, type: "saveIssueDraft", draft: data }
        : {
            ...common,
            type: "commitIssueCase",
            manualReason: reason,
            reviewed: checked,
            target: to,
          };
      assertClean({ description, reason, ...(draft ? { data } : { to }) });
      const key = JSON.stringify(body);
      if (last.current.body !== key) last.current = { body: key, id: crypto.randomUUID() };
      const result = await request<Refs>(space, "", { ...body, requestId: last.current.id });
      dirty.current = false;
      saved(result);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const tools = src?.tools ?? [];
  return (
    <Modal
      title={start.mark ? "标记线上问题" : old?.current_link_id ? "更换关联用例" : "转为评测用例"}
      large
      close={leave}
    >
      <form
        className="is-editor case-form"
        onChange={(e) => {
          dirty.current = true;
          if (!(e.target instanceof HTMLInputElement && e.target.type === "checkbox"))
            confirm(false);
        }}
        onSubmit={(e) => e.preventDefault()}
      >
        {!start.mark && (
          <div className="is-steps">
            {["核对来源", "编辑用例", "确认入集"].map((s, i) => (
              <button
                key={s}
                type="button"
                disabled={i > page || busy}
                className={i === page ? "now" : ""}
                onClick={() => move(i)}
              >
                {i + 1}　{s}
              </button>
            ))}
          </div>
        )}
        <div className={page === 2 || start.mark ? "stack" : "is-columns"}>
          {page !== 2 && (
            <div className={"is-evidence stack " + (page ? "is-secondary" : "")}>
              <div className="between">
                <b>来源证据</b>
                <button type="button" className="link violet" onClick={read}>
                  <RefreshCw size={13} />
                  刷新证据
                </button>
              </div>
              {src && (
                <>
                  <div>
                    <b>{src.flags.agent}</b> {src.flags.version}
                    <small>
                      {src.flags.platform} · {spanId ? "步骤 " + spanId : "整条运行"}
                    </small>
                  </div>
                  {!src.missing && <Evidence space={space} start={start} />}
                  {src.manual && (
                    <div className="notice">
                      {src.missing ? "来源已不可读" : "链路或输入不完整"}，请手工重建并注明局限。
                    </div>
                  )}
                  {!start.mark && (
                    <>
                      <small>选择脱敏输入，实际输出与工具操作仅供参考。</small>
                      {src.inputs.map((v, i) => (
                        <div className="is-observed" key={i}>
                          <small>{v.path}</small>
                          <div>{v.text}</div>
                          <button
                            type="button"
                            disabled={v.text.length > 4000}
                            onClick={() => {
                              patch({ input: v.text });
                              if (!page) move(0);
                            }}
                          >
                            {v.text.length > 4000
                              ? "超过 4000 字，请精简后填写"
                              : data.input === v.text
                                ? "已选取"
                                : "使用此输入"}
                          </button>
                        </div>
                      ))}
                      {!!tools.length && (
                        <div>
                          <small>观察到的工具</small>
                          {tools.map((t) => (
                            <div className="between" key={t}>
                              <code>{t}</code>
                              {page === 1 && mode !== "link" && (
                                <div className="row">
                                  {(["required", "forbidden"] as const).map((k) => (
                                    <button
                                      type="button"
                                      key={k}
                                      disabled={
                                        data.required.includes(t) ||
                                        data.forbidden.includes(t) ||
                                        t.length > 100 ||
                                        data[k].length >= 30
                                      }
                                      className="link violet"
                                      onClick={() => patch({ [k]: [...data[k], t] })}
                                    >
                                      {k === "required" ? "必需" : "禁用"}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          )}
          {page === 0 ? (
            <div className="stack">
              <label>
                问题类型
                <select
                  disabled={!!old}
                  value={category}
                  onChange={(e) => choose(e.target.value as typeof category)}
                >
                  {categories.map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
              <label>
                风险等级
                <select value={severity} onChange={(e) => risk(e.target.value as typeof severity)}>
                  {risks.map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
              <label>
                问题说明
                <textarea
                  rows={4}
                  value={description}
                  maxLength={1000}
                  placeholder="观察到什么偏差？请隐去客户信息。"
                  onChange={(e) => describe(e.target.value)}
                />
              </label>
              {description !== sanitizeText(description) && (
                <button type="button" onClick={() => describe(sanitizeText(description))}>
                  替换敏感信息
                </button>
              )}
              {src?.manual && !start.mark && (
                <label>
                  手工重建原因
                  <textarea
                    value={reason}
                    placeholder="缺少哪些信息，依据什么补全"
                    maxLength={500}
                    onChange={(e) => explain(e.target.value)}
                  />
                </label>
              )}
            </div>
          ) : page === 1 ? (
            <div className="stack">
              <label>
                用例处理
                <select value={mode} onChange={(e) => select(e.target.value as typeof mode)}>
                  <option value="append">新增用例</option>
                  <option value="link">关联已有用例</option>
                  <option value="create">新建评测集</option>
                </select>
              </label>
              {mode === "link" ? (
                <p>下一步选择评测集和已有用例，不会新增版本。</p>
              ) : (
                <>
                  <label>
                    用例 ID
                    <input
                      value={data.id}
                      maxLength={100}
                      onChange={(e) => patch({ id: e.target.value })}
                    />
                  </label>
                  <label>
                    用户输入
                    <textarea
                      rows={3}
                      value={data.input}
                      maxLength={4000}
                      onChange={(e) => patch({ input: e.target.value })}
                      placeholder="填写可在测试环境独立执行的任务"
                    />
                  </label>
                  {data.input !== sanitizeText(data.input) && (
                    <button
                      type="button"
                      onClick={() => patch({ input: sanitizeText(data.input) })}
                    >
                      替换敏感信息
                    </button>
                  )}
                  {src?.constraints && (
                    <div className="notice">
                      质量证据修订 {src.constraints.sourceRev} · 违规规则{" "}
                      {src.constraints.violations.join("、") || "无"}
                      <p>只复制配置，不带实际调用参数。请核对测试工具名与字段映射。</p>
                      {(["hint", "must"] as const)
                        .map((mode) => (
                          <button
                            key={mode}
                            type="button"
                            onClick={() => {
                              const x = src.constraints!;
                              setCopied(x.resultId);
                              patch({
                                trajectory: {
                                  ...x.config,
                                  rules: x.config.rules.map((r) =>
                                    r.mode === "risk" ? { ...r, mode } : r,
                                  ),
                                },
                              });
                            }}
                          >
                            {src.constraints!.config.rules.some((r) => r.mode === "risk")
                              ? "复制约束 · 仅加查转" + (mode === "hint" ? "观察" : "必过")
                              : "复制轨迹约束"}
                          </button>
                        ))
                        .filter(
                          (_, i) =>
                            !i || src.constraints!.config.rules.some((r) => r.mode === "risk"),
                        )}
                    </div>
                  )}
                  <TrajectoryEditor
                    space={space}
                    value={data.trajectory}
                    set={(trajectory) => patch({ trajectory })}
                  />
                  <CaseRules
                    {...data}
                    setFields={(fields) => patch({ fields })}
                    setRequired={(required) => patch({ required })}
                    setForbidden={(forbidden) => patch({ forbidden })}
                  />
                  <label>
                    参考标准
                    <textarea
                      rows={2}
                      value={data.reference}
                      maxLength={8000}
                      onChange={(e) => patch({ reference: e.target.value })}
                      placeholder="无预期字段时必填，须启用 Judge"
                    />
                  </label>
                  <label>
                    用例及格线
                    <input
                      type="number"
                      min="1"
                      max="100"
                      value={data.threshold}
                      onChange={(e) => patch({ threshold: e.target.value })}
                      placeholder="沿用实验设置"
                    />
                  </label>
                </>
              )}
            </div>
          ) : (
            <div
              className="stack"
              onChange={() => {
                accept(false);
                review(false);
                confirm(false);
              }}
            >
              <div className="between">
                <b>目标评测集</b>
                <button
                  type="button"
                  className="link violet"
                  onClick={() => {
                    target("");
                    associate("");
                    refresh();
                    confirm(false);
                    review(false);
                  }}
                >
                  刷新版本
                </button>
              </div>
              {mode !== "create" ? (
                <>
                  <label>
                    选择集合
                    <select
                      value={dsId}
                      onChange={(e) => {
                        target(e.target.value);
                        associate("");
                      }}
                    >
                      <option value="">请选择最新版本</option>
                      {datasets.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name} · v{d.version ?? 1} · {d.cases.length}/100
                        </option>
                      ))}
                    </select>
                  </label>
                  {mode === "link" && (
                    <label>
                      已有用例
                      <select value={link} onChange={(e) => associate(e.target.value)}>
                        <option value="">请选择</option>
                        {ds?.cases.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.id} · {c.input.slice(0, 45)}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {candidate &&
                    matches.map((m) => (
                      <div key={m.id} className="is-match">
                        <div className="between">
                          <b>
                            {m.kind === "exact"
                              ? "已有完全相同用例"
                              : m.kind === "input"
                                ? "输入相同，规则不同"
                                : "相似输入"}
                          </b>
                          <button
                            type="button"
                            onClick={() => {
                              select("link");
                              associate(m.id);
                              review(false);
                              confirm(false);
                            }}
                          >
                            关联 {m.id}
                          </button>
                        </div>
                        <CaseSummary item={ds!.cases.find((c) => c.id === m.id)!} />
                      </div>
                    ))}
                  {mode === "append" && (
                    <button
                      type="button"
                      onClick={() => {
                        select("create");
                        review(false);
                        confirm(false);
                      }}
                    >
                      新建单条用例评测集
                    </button>
                  )}
                </>
              ) : (
                <label>
                  新评测集名称
                  <input value={name} maxLength={100} onChange={(e) => rename(e.target.value)} />
                </label>
              )}
              {mode === "link"
                ? item && <CaseSummary item={item} />
                : candidate && <CaseSummary item={candidate} />}
              <small>
                {mode === "create"
                  ? "将创建 v1，含 1 条用例"
                  : mode === "link"
                    ? "仅关联，不修改已有用例"
                    : ds
                      ? "将生成 v" +
                        ((ds.version ?? 1) + 1) +
                        "，含 " +
                        (ds.cases.length + 1) +
                        " 条用例"
                      : "请重新选择集合"}
              </small>
              <div className="notice">
                保存后用例可随评测集导出并保留历史版本。运行时 Agent 接收输入，Judge
                可见参考标准和执行证据。本次保存不会发起调用。
              </div>
            </div>
          )}
        </div>
        {page === 2 && mode === "append" && matches.some((m) => m.kind === "input") && (
          <label className="is-check">
            <input type="checkbox" checked={diff} onChange={(e) => accept(e.target.checked)} />
            已核对相同输入下的规则差异
          </label>
        )}
        {(page !== 0 || start.mark) && (
          <label className="is-check">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => confirm(e.target.checked)}
            />
            已检查并移除敏感信息
          </label>
        )}
        {page === 2 && (
          <label className="is-check">
            <input type="checkbox" checked={checked} onChange={(e) => review(e.target.checked)} />
            已核对正确行为与目标版本
          </label>
        )}
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <div className="actions">
          {page > 0 && (
            <button type="button" onClick={() => move(page - 1)}>
              上一步
            </button>
          )}
          {!old?.current_link_id && (page === 1 || start.mark) && (
            <button
              type="button"
              className={start.mark ? "primary" : ""}
              disabled={busy || !src}
              onClick={() => save(true)}
            >
              {start.mark ? "保存问题" : "保存脱敏草稿"}
            </button>
          )}
          {!start.mark && (
            <button
              type="button"
              disabled={busy || !src}
              className="primary"
              onClick={() => (page === 2 ? save(false) : next())}
            >
              {page === 2 ? <ShieldCheck size={16} /> : <ArrowRight size={16} />}
              {page === 2 ? "确认保存" : "下一步"}
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}
