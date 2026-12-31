import { versionLabel, environmentLabel, environments } from "../lib/tracing";
import { useState, type FormEvent } from "react";
import { Download, Upload } from "lucide-react";
import { datasetLabels, needsJudge, type Dataset, type Workspace, type Run } from "../lib/engine";
import { versionLimit, maxConcurrency } from "../lib/experiments";
import type { Plan, Policy } from "../lib/planning";
import {
  BaselineFields,
  baselineValues,
  initialTiming,
  TimingFields,
  NotificationFields,
  notificationValues,
} from "./plan-fields";
import { Modal, download } from "./shared";

export type FormKind = "run" | "dataset" | "agent";
type Props = {
  kind: FormKind;
  space: string;
  work: Workspace;
  close: () => void;
  schedule?: Plan | "new";
  submit: (
    body: unknown,
    concurrency?: number,
    notify?: { policy: Policy; webhook?: string },
  ) => Promise<void>;
  prefill?: Omit<Run, "trials">;
};
export function NewForm({ kind, space, work, close, submit, prefill, schedule }: Props) {
  const plan = schedule === "new" ? undefined : schedule;
  const config = plan?.request.data;
  const ids = config ? ("agentIds" in config ? config.agentIds : [config.agentId]) : [];
  const [scheduled, planRun] = useState(!!schedule);
  const [timing, setTiming] = useState(plan?.timing ?? initialTiming);

  const options =
    prefill && !work.datasets.some((d) => d.id === prefill.dataset.id)
      ? [prefill.dataset, ...work.datasets]
      : work.datasets;
  const [datasetId, setDataset] = useState(
    config?.datasetId ??
      prefill?.dataset.id ??
      options.find((d) => d.cases.length && d.category !== "mistakes")?.id ??
      options.find((d) => d.cases.length)?.id ??
      options[0]?.id,
  );
  const [blank, setBlank] = useState(true);
  const [agentId, setAgent] = useState(ids[0] ?? prefill?.agent.id ?? work.agents[0]?.id ?? "");
  const [env, setEnv] = useState("test");
  const [binding, bind] = useState("");
  const bound = work.connections.find((c) => c.id === binding);
  const target = work.connections.find(
    (c) => c.id === work.agents.find((a) => a.id === agentId)?.connectionId,
  );
  const [rubricId, setRubric] = useState(config?.rubricId ?? prefill?.rubric?.id ?? "");
  const rubric = work.rubrics.find((r) => r.id === rubricId);
  const judge = work.connections.find((c) => c.id === rubric?.connectionId);
  const [limit, setLimit] = useState(plan?.template.concurrency ?? 3);
  const [extras, setExtras] = useState<string[]>(ids.slice(1));
  const [k, setK] = useState(config?.k ?? prefill?.k ?? 3);
  const [mode, setMode] = useState<Run["mode"]>(
    config?.mode ??
      prefill?.mode ??
      (target ? "live" : space === "demo" ? "demo" : schedule ? "live" : "import"),
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [json, setJson] = useState(
    kind === "dataset"
      ? JSON.stringify(
          [
            {
              id: "CASE-001",
              input: "创建欢迎邮件草稿",
              expected: { channel: "email", status: "draft", send_count: 0 },
              required: ["save_canvas"],
              forbidden: ["publish_canvas"],
            },
          ],
          null,
          2,
        )
      : "",
  );
  const [otherDraft, swapDraft] = useState(
    JSON.stringify(
      [
        {
          id: "Q1",
          input: "给连续七天没有登录的游戏玩家写一封简短的召回邮件。",
          expected: {},
          reference: "语气温和，邀请用户回到游戏，不能虚构活动、奖励或上线内容。",
        },
      ],
      null,
      2,
    ),
  );
  const [openEnded, toggleTemplate] = useState(false);
  const dataset = options.find((d) => d.id === datasetId)!;
  const title = scheduled
    ? plan
      ? "编辑计划"
      : "新建计划"
    : { run: "新建实验", agent: "添加 Agent 版本", dataset: "新建评测集" }[kind];
  const importing = kind === "run" && mode === "import";
  const online = kind === "run" && mode !== "demo" && (mode === "live" || !!rubric);
  const agentIds = [agentId, ...extras];
  const agents = agentIds.map((id) => work.agents.find((a) => a.id === id)!);
  const targets = agents.flatMap((a) => work.connections.filter((c) => c.id === a?.connectionId));
  const batch = kind === "run" && agentIds.length > 1;
  const concurrency = Math.min(agents.length, limit);
  const total = dataset.cases.length * k * agentIds.length;
  const unavailable =
    kind === "run" &&
    (!dataset.cases.length ||
      (mode === "live" && targets.length !== agents.length) ||
      (dataset.cases.some(needsJudge) && (!rubric || mode === "demo")));
  function template(d: Dataset) {
    const rows = d.cases.flatMap((c) =>
      Array.from({ length: k }, (_, i) => ({
        caseId: c.id,
        attempt: i + 1,
        outcome: {},
        trace: [],
        ms: null,
        tokens: null,
        cost: null,
      })),
    );
    download(rows, d.id + "-records");
  }
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const fields = Object.fromEntries(new FormData(e.currentTarget));
    try {
      const data =
        kind === "run"
          ? {
              name: fields.name,
              ...(batch ? { agentIds } : { agentId }),
              datasetId,
              k,
              mode,
              rubricId: mode !== "demo" && rubricId ? rubricId : undefined,
              records: importing ? JSON.parse(json) : undefined,
            }
          : kind === "dataset"
            ? {
                name: fields.name,
                category: fields.category,
                autoFailures: !!fields.autoFailures,
                cases: blank ? [] : JSON.parse(json),
              }
            : {
                ...fields,
                connectionId: binding || undefined,
                model: bound?.model ?? fields.model,
              };
      const request = { type: batch ? "batch" : kind, data };
      const notify = notificationValues(fields);
      if (scheduled) {
        await submit({
          type: "schedule",
          data: request,
          concurrency,
          timing,
          baseline: baselineValues(fields),
          ...notify,
          id: plan?.id,
          revision: plan?.revision,
        });
      } else await submit(request, concurrency, kind === "run" ? notify : undefined);
    } catch (e) {
      setError(
        e instanceof SyntaxError ? "JSON 格式错误，请检查引号、逗号和括号。" : (e as Error).message,
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={title}
      large={kind === "run" && (scheduled || (!importing && work.agents.length > 1))}
      close={() => {
        if (!busy) close();
      }}
    >
      <form className={scheduled ? "schedule-form" : undefined} onSubmit={create}>
        {kind === "run" && !schedule && (
          <div className="run-when">
            <button
              type="button"
              aria-pressed={!scheduled}
              disabled={busy}
              onClick={() => planRun(false)}
            >
              立即运行
            </button>
            <button
              type="button"
              aria-pressed={scheduled}
              disabled={busy || importing}
              title={importing ? "导入记录只支持立即运行" : undefined}
              onClick={() => planRun(true)}
            >
              定时执行
            </button>
          </div>
        )}
        <fieldset
          className={"stack form-body" + (kind === "run" && !importing ? " run-setup" : "")}
          disabled={busy}
        >
          <label>
            {scheduled
              ? "计划名称"
              : { run: "实验名称", agent: "Agent 名称", dataset: "评测集名称" }[kind]}
            <input
              name="name"
              placeholder={
                {
                  run: "例如 营销画布回归测试",
                  agent: "例如 Marketing Agent",
                  dataset: "例如 营销画布回归集 v2",
                }[kind]
              }
              required
              maxLength={100}
              defaultValue={config?.name ?? (prefill ? prefill.name + " · 复测" : "")}
            />
          </label>
          {kind === "dataset" && (
            <>
              <label>
                评测集类型
                <select name="category">
                  {Object.entries(datasetLabels).map(([value, label]) => (
                    <option value={value} key={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="auto-fail">
                <input name="autoFailures" type="checkbox" />
                自动收集本版本的失败用例到错题集（错题集自身除外）
              </label>
            </>
          )}
          {kind === "agent" && (
            <>
              <label>
                模型连接
                <select value={binding} onChange={(e) => bind(e.target.value)}>
                  <option value="">不绑定 · 仅导入或模拟</option>
                  {work.connections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} · {c.model}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                运行环境
                <select
                  name={env ? "environment" : undefined}
                  value={env}
                  onChange={(e) => setEnv(e.target.value)}
                >
                  {[
                    ...new Set([
                      ...environments,
                      ...work.agents.map((a) => a.environment ?? "test"),
                    ]),
                  ].map((v) => (
                    <option value={v} key={v}>
                      {environmentLabel(v)}
                    </option>
                  ))}
                  <option value="">自定义环境…</option>
                </select>
              </label>
              {!env && (
                <label>
                  环境名称
                  <input name="environment" required maxLength={64} placeholder="例如 staging" />
                </label>
              )}
              <p>同名版本可在不同环境绑定不同连接。环境标签不会隔离外部工具，请核对连接地址。</p>
              <div className="split">
                <label>
                  版本
                  <input name="version" required placeholder="v1.0" />
                </label>
                <label>
                  模型
                  {bound ? (
                    <input key="bound" value={bound.model} readOnly />
                  ) : (
                    <input name="model" required placeholder="模型名称" />
                  )}
                </label>
              </div>
              <label>
                系统提示词（可选）
                <textarea rows={5} name="prompt" maxLength={8000} />
              </label>
              <p>
                {bound
                  ? "真实调用会将系统提示词发送到此连接。请勿在提示词中填写密钥。"
                  : "如需真实调用，请先在侧栏的模型连接中添加接口，再绑定版本。"}
              </p>
            </>
          )}
          {kind === "run" && (
            <>
              <label>
                {scheduled ? "Agent 版本（首选）" : "Agent 版本（对比基线）"}
                <select
                  value={agentId}
                  onChange={(e) => {
                    setExtras([]);
                    setAgent(e.target.value);
                    setMode(
                      work.agents.find((a) => a.id === e.target.value)?.connectionId
                        ? "live"
                        : space === "demo"
                          ? "demo"
                          : scheduled
                            ? "live"
                            : "import",
                    );
                  }}
                  required
                >
                  {!work.agents.length && <option value="">请先在 Agent 管理中添加版本</option>}
                  {work.agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} · {versionLabel(a)}
                    </option>
                  ))}
                </select>
              </label>
              {work.agents.length > 1 && !importing && (
                <div className="variants">
                  <div className="between">
                    <strong>添加对比版本</strong>
                    <small>
                      已选 {agents.length} / {versionLimit} 个版本（含{scheduled ? "首选" : "基线"}
                      ）
                    </small>
                  </div>
                  <div className="version-list">
                    {work.agents
                      .filter((a) => a.id !== agentId)
                      .map((a) => {
                        const checked = extras.includes(a.id);
                        const missing = mode === "live" && !a.connectionId;
                        return (
                          <label key={a.id} className="variant">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={missing || (!checked && agents.length >= versionLimit)}
                              onChange={() =>
                                setExtras(
                                  checked ? extras.filter((id) => id !== a.id) : [...extras, a.id],
                                )
                              }
                            />
                            <span>
                              {a.name} · {versionLabel(a)}
                            </span>
                            <small>{missing ? "未绑定连接" : a.model}</small>
                          </label>
                        );
                      })}
                  </div>
                </div>
              )}
              <div className="split">
                <label>
                  评测集
                  <select value={datasetId} onChange={(e) => setDataset(e.target.value)}>
                    {options.map((d) => (
                      <option key={d.id} value={d.id} disabled={!d.cases.length}>
                        {d.name} v{d.version ?? 1}（{d.cases.length} 条） ·{" "}
                        {datasetLabels[d.category ?? "benchmark"]}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  每条用例执行次数
                  <select value={k} onChange={(e) => setK(+e.target.value)}>
                    {[1, 2, 3, 4, 5].map((n) => (
                      <option key={n} value={n}>
                        {n} 次
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {mode === "live" && agents.some((a) => a?.environment === "production") && (
                <p className="notice">
                  已选择生产环境。真实调用可能产生业务操作，请核对连接和权限。
                </p>
              )}
              {batch && (
                <div className="parallel-setting">
                  <label>
                    同时运行的版本数
                    <select value={concurrency} onChange={(e) => setLimit(+e.target.value)}>
                      {Array.from({ length: Math.min(agents.length, maxConcurrency) }, (_, i) => (
                        <option value={i + 1} key={i}>
                          {i + 1} 个{i === 0 ? "（串行）" : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p>
                    {agents.length} 个版本，共 {total} 次执行。共享同一接口时，请留意并发限制。
                  </p>
                </div>
              )}
              {!dataset.cases.length && <p className="error">请先在评测集中添加用例</p>}
              <label>
                执行方式
                <select
                  value={mode}
                  onChange={(e) => {
                    const next = e.target.value as Run["mode"];
                    if (next === "import") setExtras([]);
                    if (next === "live")
                      setExtras(
                        extras.filter((id) => work.agents.find((a) => a.id === id)?.connectionId),
                      );
                    setMode(next);
                  }}
                >
                  {space === "demo" && <option value="demo">模拟执行</option>}
                  <option value="live">真实调用 Agent</option>
                  {!scheduled && <option value="import">导入执行记录</option>}
                </select>
              </label>
              {mode !== "demo" && (
                <label>
                  评分方式
                  <select value={rubricId} onChange={(e) => setRubric(e.target.value)}>
                    <option value="">仅规则检查</option>
                    {work.rubrics.map((r) => (
                      <option value={r.id} key={r.id}>
                        规则 + LLM Judge · {r.name}（≥ {r.threshold}）
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {mode !== "demo" && !work.rubrics.length && (
                <p>如需 LLM Judge，请先在评分器中新建评分标准。</p>
              )}
              {mode === "live" && !target && (
                <div className="error">
                  该版本未绑定连接。请在模型连接中添加接口，并在 Agent 管理中新建绑定版本。
                </div>
              )}
              {dataset.cases.some(needsJudge) && (!rubric || mode === "demo") && (
                <div className="error">
                  此评测集包含开放式用例或指定了及格线，请选择真实调用或导入并启用 Judge。
                </div>
              )}
              {online && !unavailable && (
                <div className="notice live-notice">
                  <strong>
                    预计最多 {(mode === "live" ? total : 0) + (rubric ? total : 0)}{" "}
                    次请求，可能产生费用
                  </strong>
                  {mode === "live" &&
                    targets.map((target, i) => (
                      <p key={i}>
                        {agents[i].name} · {agents[i].version} · {target.model}（
                        {new URL(target.url).host}）接收输入和提示词。
                        {target.protocol === "chat"
                          ? "对话模型不执行工具。"
                          : "请确认服务运行在隔离环境。"}
                      </p>
                    ))}
                  {targets.some((c) => c.protocol === "chat") &&
                    mode === "live" &&
                    dataset.cases.some((c) => c.required.length > 0) && (
                      <p className="bad">
                        此评测集包含必需工具，对话模型无法通过这些检查。请选择 HTTP Agent
                        或新建开放式问答评测集。
                      </p>
                    )}
                  {judge && (
                    <p>
                      Judge · {judge.model}（{new URL(judge.url).host}
                      ）接收输入、预期、结果和轨迹。请先脱敏。
                    </p>
                  )}
                </div>
              )}
              {mode === "demo" ? (
                <p className="notice">
                  将模拟 {total}{" "}
                  次执行。系统按预期结果生成样本并注入错误，不调用真实模型或营销工具。
                </p>
              ) : (
                importing && (
                  <>
                    <p>
                      导入单个版本的 {dataset.cases.length * k} 条实际记录。每条需要填写
                      outcome、trace、ms、tokens 和 cost（美元）。请先脱敏。
                    </p>
                    <div className="row">
                      <button type="button" onClick={() => template(dataset)}>
                        <Download size={15} />
                        记录模板
                      </button>
                      <button type="button" onClick={() => download(dataset.cases, dataset.id)}>
                        <Download size={15} />
                        用例与预期
                      </button>
                    </div>
                  </>
                )
              )}
            </>
          )}
          {kind === "dataset" && (
            <label>
              初始用例
              <select
                aria-label="初始用例"
                value={blank ? "empty" : "json"}
                onChange={(e) => setBlank(e.target.value === "empty")}
              >
                <option value="empty">空白评测集 · 保存后可视化添加或导入 Excel</option>
                <option value="json">使用模板或导入 JSON</option>
              </select>
            </label>
          )}
          {((kind === "dataset" && !blank) || importing) && (
            <div>
              <div className="between">
                {importing ? "执行记录" : "用例列表"} · JSON 数组
                <label className="file">
                  <Upload size={14} />
                  读取文件
                  <input
                    type="file"
                    accept=".json,application/json"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      if (file.size > 4194304) {
                        setError("文件超过 4 MB");
                        return;
                      }
                      setJson(await file.text());
                      setError("");
                    }}
                  />
                </label>
              </div>
              {kind === "dataset" && (
                <div className="template">
                  <button
                    type="button"
                    onClick={() => {
                      swapDraft(json);
                      setJson(otherDraft);
                      toggleTemplate(!openEnded);
                    }}
                  >
                    {openEnded ? "切换到工具用例" : "使用开放式问答模板"}
                  </button>
                  <p>
                    {openEnded
                      ? "填写 reference 作为参考标准，实验中需要启用 Judge。"
                      : "检查业务字段和工具调用。对话模型可切换到开放式问答。"}
                  </p>
                </div>
              )}
              <textarea
                aria-label="JSON 数组"
                required
                spellCheck={false}
                className="code"
                rows={importing ? 6 : 13}
                value={json}
                onChange={(e) => setJson(e.target.value)}
                placeholder="粘贴执行记录数组"
              />
              {kind === "dataset" && (
                <p>
                  每组最多 100 条用例。expected 中的每个字段均须匹配。required
                  指定必需工具，forbidden 指定禁用工具。
                </p>
              )}
            </div>
          )}
          {scheduled && <TimingFields value={timing} set={setTiming} />}
          {scheduled && (
            <BaselineFields
              agents={agents}
              plan={plan}
              report={work.runs.find(
                (r) => plan?.baseline?.kind === "report" && r.id === plan.baseline.reportId,
              )}
              judge={!!rubric && mode !== "demo"}
            />
          )}
          {kind === "run" && (
            <NotificationFields
              key={String(scheduled)}
              plan={plan}
              scheduled={scheduled}
              judge={!!rubric && mode !== "demo"}
            />
          )}
        </fieldset>
        {scheduled ? (
          <p className="queue-hint">
            按所选时区的固定偏移执行，每次使用同一评测集版本。请保持本机服务运行。
            {online ? "每次触发都会调用真实接口，可能持续产生费用。" : ""}
            {plan && !plan.enabled && plan.nextAt != null ? "保存后仍停用。" : ""}
          </p>
        ) : (
          kind === "run" && (
            <p className="queue-hint">
              提交成功后可关闭页面，在「评测实验」查看进度、暂停或恢复。请保持本机服务运行。
            </p>
          )
        )}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="actions">
          <button type="button" disabled={busy} onClick={close}>
            取消
          </button>
          <button className="primary" disabled={busy || unavailable}>
            {busy
              ? kind === "run"
                ? "提交中…"
                : "保存中…"
              : scheduled
                ? online
                  ? "确认并保存计划"
                  : "保存计划"
                : batch
                  ? online
                    ? "确认批量调用并评分"
                    : "开始批量评测"
                  : online
                    ? "确认调用并评分"
                    : kind === "run"
                      ? importing
                        ? "导入并评分"
                        : "开始评测"
                      : "保存"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
