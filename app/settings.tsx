import { useState, useEffect, type FormEvent } from "react";
import {
  Cable,
  KeyRound,
  Plus,
  Trash2,
  Copy,
  SlidersHorizontal,
  PlugZap,
  Server,
  MessagesSquare,
} from "lucide-react";
import type { Connection, Rubric, Workspace } from "../lib/engine";
import { DesktopConnection, OfficialConnection } from "./workbuddy";
import { Modal } from "./shared";

type Props = { work: Workspace; save: (body: unknown) => Promise<void>; go: (p: number) => void };
const defaults = [
  { name: "意图匹配", description: "准确理解用户要求，覆盖必要的信息和约束。", weight: 40 },
  { name: "事实准确", description: "回答与参考事实一致，不编造数据、活动或执行结果。", weight: 40 },
  { name: "表达质量", description: "表达清晰自然，语气符合用户场景。", weight: 20 },
];
function KeyInput({ required = false }: { required?: boolean }) {
  return (
    <label>
      API Key
      <input
        name="apiKey"
        type="password"
        autoComplete="new-password"
        spellCheck={false}
        maxLength={4096}
        required={required}
        placeholder={required ? "输入新的密钥" : "无需鉴权时可留空"}
      />
    </label>
  );
}
function ConnectionEditor({
  local,
  save,
  entry,
  close,
}: {
  local: boolean;
  save: Props["save"];
  entry?: Connection;
  close: () => void;
}) {
  const [protocol, setProtocol] = useState("chat"),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const official = protocol === "cloud_acp" || protocol === "desktop_openapi";
  const [remove, setRemove] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const { apiKey, ...data } = Object.fromEntries(new FormData(e.currentTarget));
    setError("");
    setBusy(true);
    try {
      await save(
        entry
          ? { type: "credential", id: entry.id, apiKey: remove ? "" : apiKey }
          : {
              type: "connection",
              apiKey,
              data: official
                ? { ...data, protocol: "workbuddy", dispatch: protocol, version: 2 }
                : data,
            },
      );
      close();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={entry ? "管理 API Key" : "新建连接"} close={close}>
      <form onSubmit={submit}>
        {entry ? (
          <>
            <strong>
              {entry.name} · {entry.model}
            </strong>
            <p className="notice">{entry.url}</p>
            {entry.hasKey && (
              <label>
                操作
                <select
                  value={remove ? "clear" : "update"}
                  onChange={(e) => setRemove(e.target.value === "clear")}
                >
                  <option value="update">更换密钥</option>
                  <option value="clear">清除密钥</option>
                </select>
              </label>
            )}
          </>
        ) : (
          <>
            <label>
              连接名称
              <input name="name" maxLength={100} placeholder="例如 生产模型 · 测试环境" required />
            </label>
            <label>
              接口类型
              <select
                name="protocol"
                value={protocol}
                onChange={(e) => setProtocol(e.target.value)}
              >
                <option value="chat">Chat Completions 兼容模型</option>
                <option value="http">HTTP Agent 服务</option>
                {local && (
                  <>
                    <option value="workbuddy">WorkBuddy 桌面端</option>
                    <option value="cloud_acp">WorkBuddy 官方 OpenAPI · 云端任务</option>
                    <option value="desktop_openapi">WorkBuddy 官方 OpenAPI · 本地助理</option>
                  </>
                )}
              </select>
            </label>
            {protocol === "workbuddy" || official ? (
              <>
                {protocol !== "cloud_acp" && (
                  <label>
                    桌面端版本
                    <input
                      name="desktopVersion"
                      placeholder="例如 5.13.1"
                      maxLength={64}
                      required
                    />
                  </label>
                )}
                <label>
                  计划模型
                  <input
                    name="model"
                    placeholder={official ? "实际模型无法核实时填未知" : "填写客户端当前选择的模型"}
                    maxLength={100}
                    required
                  />
                </label>
                <p>
                  {official
                    ? "保存后通过官方应用授权。真实任务可能消耗积分，仅允许合成数据。" +
                      (protocol === "desktop_openapi"
                        ? "本地助理另需配对专用设备。"
                        : "每次尝试使用独立云端任务。")
                    : "通过本机 MCP 领取合成任务。版本与模型由你填写，实际路由未核实。保存后请完成本机配对。"}
                </p>
              </>
            ) : (
              <>
                <label>
                  完整接口地址
                  <input
                    key={protocol}
                    type="url"
                    name="url"
                    defaultValue={
                      protocol === "chat" ? "https://api.openai.com/v1/chat/completions" : ""
                    }
                    placeholder="https://example.com/agent/run"
                    required
                  />
                </label>
                <label>
                  模型 ID
                  <input
                    name="model"
                    maxLength={100}
                    placeholder="填写服务接受的模型标识"
                    required
                  />
                </label>
                <p>
                  {protocol === "chat"
                    ? "可用于被测 Agent 或 LLM Judge。请填写完整的 POST 地址。"
                    : "仅用于被测 Agent。服务须返回 outcome 和 trace，请使用隔离的测试环境。"}
                </p>
              </>
            )}
          </>
        )}
        {protocol === "workbuddy" || official ? null : !remove ? (
          <>
            <KeyInput required={!!entry} />
            <p>
              密钥在本机加密保存，调用时以 Bearer 方式发送。请确认地址可信，保存后不能修改目标地址。
            </p>
          </>
        ) : (
          <p className="error">清除后，引用此连接的所有版本和评分标准都将不带密钥发起请求。</p>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={close}>
            取消
          </button>
          <button disabled={busy} className="primary">
            {remove ? "确认清除" : "保存连接"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
export function Connections({
  local,
  work,
  save,
  go,
  test,
}: { local: boolean; test: (id: string) => Promise<unknown> } & Props) {
  const [edit, setEdit] = useState<Connection | "new">(),
    [probing, setProbing] = useState(""),
    [result, setResult] = useState({ id: "", error: "" });
  async function probe(c: Connection) {
    setProbing(c.id);
    setResult({ id: "", error: "" });
    try {
      await test(c.id);
      setResult({ id: c.id, error: "" });
    } catch (e) {
      setResult({ id: c.id, error: (e as Error).message });
    } finally {
      setProbing("");
    }
  }
  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <h2>模型与 Agent 接口 · {work.connections.length}</h2>
          <button className="primary" onClick={() => setEdit("new")}>
            <Plus size={16} />
            新建连接
          </button>
        </div>
        {!work.connections.length && (
          <div className="onboard">
            <Cable size={28} />
            <h3>连接第一个模型或 Agent 服务</h3>
            <p>对话模型可用于生成回答和评审。已有工具调用能力的 Agent 可通过 HTTP 接口接入。</p>
          </div>
        )}
        {work.connections.map((c) =>
          c.protocol === "workbuddy" ? (
            c.dispatch === "claim" ? (
              <DesktopConnection key={c.id} c={c} save={save} />
            ) : (
              <OfficialConnection key={c.id} c={c} save={save} />
            )
          ) : (
            <div className="connection" key={c.id}>
              <div className="between">
                <div className="row">
                  {c.protocol === "chat" ? <MessagesSquare size={19} /> : <Server size={19} />}
                  <h3>{c.name}</h3>
                  <span className={c.hasKey ? "badge" : "muted"}>
                    <KeyRound size={13} /> {c.hasKey ? "密钥已配置" : "无密钥"}
                  </span>
                </div>
                <div className="row">
                  {c.protocol === "chat" && (
                    <button disabled={!!probing} onClick={() => probe(c)}>
                      <PlugZap size={15} />
                      {probing === c.id ? "测试中…" : "测试连接"}
                    </button>
                  )}
                  <button
                    onClick={() => {
                      setEdit(c);
                      setResult({ id: "", error: "" });
                    }}
                  >
                    管理密钥
                  </button>
                </div>
              </div>
              <p>
                {c.protocol === "http" ? "HTTP Agent" : "Chat Completions"}　·　{c.model}
              </p>
              <code>{c.url}</code>
              {result.id === c.id && (
                <p role="status" className={result.error ? "bad" : "good"}>
                  {result.error || "连接成功，已收到模型回复"}
                </p>
              )}
            </div>
          ),
        )}
      </section>
      <section className="panel padded stack">
        <h2>使用连接</h2>
        <p>测试连接会向对话模型发送一次简短请求，可能产生费用。HTTP Agent 只在实验中调用。</p>
        <div className="row">
          <button onClick={() => go(3)}>前往 Agent 管理</button>
          <button onClick={() => go(5)}>配置 LLM Judge</button>
        </div>
      </section>
      {edit && (
        <ConnectionEditor
          local={local}
          entry={edit === "new" ? undefined : edit}
          save={save}
          close={() => setEdit(undefined)}
        />
      )}
    </>
  );
}

function RubricEditor({
  work,
  save,
  close,
  initial,
}: { initial?: Rubric; close: () => void } & Pick<Props, "work" | "save">) {
  const [dims, change] = useState(initial?.dimensions ?? defaults);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  function update(i: number, patch: Partial<(typeof dims)[number]>) {
    change(dims.map((d, j) => (i === j ? { ...d, ...patch } : d)));
  }
  const total = dims.reduce((n, d) => n + d.weight, 0);
  return (
    <Modal title={initial ? "另存评分标准" : "新建评分标准"} close={close} large>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const fields = Object.fromEntries(new FormData(e.currentTarget));
          setBusy(true);
          setError("");
          try {
            await save({
              type: "rubric",
              data: { ...fields, threshold: Number(fields.threshold), dimensions: dims },
            });
            close();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          标准名称
          <input
            name="name"
            required
            maxLength={100}
            defaultValue={initial ? initial.name + " · 修订" : ""}
            placeholder="例如 召回邮件质量 v1"
          />
        </label>
        <div className="split">
          <label>
            Judge 模型
            <select required name="connectionId" defaultValue={initial?.connectionId}>
              {work.connections
                .filter((c) => c.protocol === "chat")
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} · {c.model}
                  </option>
                ))}
            </select>
          </label>
          <label>
            及格线（百分制）
            <input
              type="number"
              min={1}
              max={100}
              required
              name="threshold"
              defaultValue={initial?.threshold ?? 75}
            />
          </label>
        </div>
        <div className="between">
          <h3>评分维度 · {dims.length}/10</h3>
          <button
            type="button"
            disabled={dims.length >= 10}
            onClick={() => change([...dims, { name: "", description: "", weight: 10 }])}
          >
            <Plus size={15} />
            添加维度
          </button>
        </div>
        {dims.map((d, i) => (
          <div className="dimension" key={i}>
            <div className="dim-row">
              <label>
                维度名称
                <input
                  required
                  value={d.name}
                  maxLength={100}
                  onChange={(e) => update(i, { name: e.target.value })}
                />
              </label>
              <label>
                权重 · {total ? Math.round((d.weight * 100) / total) : 0}%
                <input
                  required
                  type="number"
                  min="1"
                  max="100"
                  value={d.weight || ""}
                  onChange={(e) => update(i, { weight: Number(e.target.value) })}
                />
              </label>
              <button
                type="button"
                className="icon"
                disabled={dims.length === 1}
                aria-label={"移除维度 " + (i + 1)}
                onClick={() => change(dims.filter((_, j) => i !== j))}
              >
                <Trash2 size={16} />
              </button>
            </div>
            <textarea
              aria-label={"评分要求 " + (i + 1)}
              placeholder="描述评审依据与达标要求"
              rows={2}
              required
              maxLength={1000}
              value={d.description}
              onChange={(e) => update(i, { description: e.target.value })}
            />
          </div>
        ))}
        <p>每项 0–4 分，按相对权重折算为百分制。所有规则检查和 Judge 得分均达标时，任务才通过。</p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={close}>
            取消
          </button>
          <button className="primary" disabled={busy}>
            保存标准
          </button>
        </div>
      </form>
    </Modal>
  );
}
export function Rubrics({ work, save, go, selected }: Props & { selected?: string }) {
  useEffect(() => {
    if (selected)
      document.getElementById("rubric-" + selected)?.scrollIntoView({ block: "center" });
  }, [selected]);
  const [edit, setEdit] = useState<Rubric | "new">();
  const available = work.connections.some((c) => c.protocol === "chat");
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>LLM Judge · 评分标准</h2>
        {available ? (
          <button className="primary" onClick={() => setEdit("new")}>
            <Plus size={16} />
            新建评分标准
          </button>
        ) : (
          <button className="primary" onClick={() => go(6)}>
            <Cable size={16} />
            配置模型连接
          </button>
        )}
      </div>
      {!work.rubrics.length && (
        <div className="onboard">
          <SlidersHorizontal size={26} />
          <h3>为开放式任务设定评审标准</h3>
          <p>
            {available
              ? "选择评审模型，设置评价维度、权重和及格线，再在实验中启用。"
              : "先添加 Chat Completions 连接，再配置评审模型和评分要求。"}
          </p>
        </div>
      )}
      {work.rubrics.map((r) => (
        <div className="connection" key={r.id} id={"rubric-" + r.id}>
          <div className="between">
            <h3>
              {r.name} {r.id === selected && <small className="violet">校准后另存</small>}
            </h3>
            <button onClick={() => setEdit(r)}>
              <Copy size={14} />
              编辑并另存
            </button>
          </div>
          <p>
            {work.connections.find((c) => c.id === r.connectionId)?.model}　·　及格线 {r.threshold}{" "}
            分
          </p>
          <details>
            <summary>{r.dimensions.map((d) => d.name).join(" / ")}</summary>
            {r.dimensions.map((d) => (
              <p key={d.name}>
                <b>
                  {d.name}（权重 {d.weight}）
                </b>
                　{d.description}
              </p>
            ))}
          </details>
        </div>
      ))}
      {edit && (
        <RubricEditor
          work={work}
          save={save}
          initial={edit === "new" ? undefined : edit}
          close={() => setEdit(undefined)}
        />
      )}
    </section>
  );
}
