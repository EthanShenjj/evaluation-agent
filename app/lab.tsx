"use client";
import { useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import {
  CheckCircle2,
  CircleAlert,
  Clock3,
  Copy,
  Download,
  Plus,
  RefreshCw,
  ShieldCheck,
  Terminal,
  X,
} from "lucide-react";
import { ReviewDiagnostics } from "./judge-policy";
import { Modal, Empty } from "./shared";
import {
  hosts,
  labels,
  waitCase,
  caseSchema,
  type LabCase,
  type Arm,
  type Specification,
  type LabRow,
  type LabEvent,
  type LabSummary,
} from "../lib/lab-types";
import type { comparison, paired } from "../lib/lab-rules";
import type { Workspace } from "../lib/engine";
import { SessionList, SessionDetail } from "./lab-sessions";
import "./lab.css";

const products = {
  direct: "CLI 直调",
  scripted: "固定脚本",
  workbuddy: "WorkBuddy",
  trae: "TRAE IDE",
  claude: "Claude Code",
  codex: "Codex",
  custom: "自研 Agent",
  harbor: "Harbor",
};
const envNames = { builtin: "内置环境", enterprise: "企业测试" };
const modes = { auto: "全自动", manual: "半自动", observe: "被动观测", import: "历史导入" };
const states: Record<string, string> = {
  queued: "排队中",
  running: "执行中",
  observing: "采集中",
  cancelled: "已取消",
  ...labels,
};
const variants: Record<string, string> = {
  success: "首次成功",
  recover: "自主纠错",
  wrong: "参数错误",
  duplicate: "重复写入",
  forbidden: "违规被拦",
  timeout: "回查超时",
};
const eventLabel = {
  shell: "终端工具",
  call: "工具调用",
  user: "用户要求",
  error: "执行异常",
  verify: "业务核验",
  skill: "Skill",
  end: "任务结束",
  mcp: "MCP",
  reply: "Agent 回复",
};
type Result = ReturnType<typeof paired>;
type Config = {
  observe: boolean;
  hosts: Arm["host"][];
  tools: string[];
  sessions?: boolean;
  ae_project?: string;
  session_profile?: Specification["sessionProfile"];
};
type List = {
  items: (LabRow & { expired?: boolean })[];
  more: boolean;
  settings?: Config;
  cases: { id: string; scenario: LabCase; origin: string }[];
  runners: {
    id: string;
    label: string;
    seen: string | null;
    listening?: boolean;
    capabilities?: {
      hosts: string[];
      method?: string;
      sessions?: boolean;
      links?: number;
      gaps?: number;
      version?: string;
      state?: string;
    };
  }[];
  baselines: { id: string; batch: string; result: Result; created: string }[];
  stats: {
    host: Arm["host"];
    mode: Specification["mode"];
    environment: Specification["environment"];
    status: string;
    channel: string;
    n: number;
  }[];
};
type Detail = {
  traceId?: string;
  events: LabEvent[];
  spec: Specification;
  summary: LabSummary | null;
  archived: boolean;
  state: string;
  scores: {
    revision: number;
    scenario: LabCase | null;
    created: string;
    result: { summary: LabSummary; advanced: unknown };
  }[];
};
const fmt = (n: number | null) => (n == null ? "—" : (n * 100).toFixed(1) + "%");
const time = (s: string | number) => new Date(s).toLocaleString("zh-CN", { hour12: false });
const json = (o: unknown) => JSON.stringify(o, null, 2);
const split = (s: string) =>
  s
    .split(/[,，\n]/)
    .map((v) => v.trim())
    .filter(Boolean);
async function request<T>(space: string, body?: unknown, query = ""): Promise<T> {
  const res = await fetch(
    "/api/lab?space=" + encodeURIComponent(space) + query,
    body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : { cache: "no-store" },
  );
  const data = await res.json();
  if (!res.ok) throw Error(data.error || "读取失败");
  return data;
}
type Action = (fn: () => Promise<void>) => void;
const initial: Arm = { host: "direct", version: "builtin-1", skill: "", model: "" };
function Field({ title, children }: { title: string; children: ReactNode }) {
  return (
    <label className="lab-field">
      <span>{title}</span>
      {children}
    </label>
  );
}
function Launch({
  space,
  data,
  work,
  act,
  done,
  seed,
}: {
  space: string;
  data: List;
  work: Workspace;
  act: Action;
  done: (key: string) => void;
  seed?: LabCase;
}) {
  const [mode, setMode] = useState("auto"),
    [environment, env] = useState("builtin"),
    [target, setTarget] = useState("");
  const [k, setK] = useState(1),
    [advanced, enable] = useState(false),
    [variable, setVariable] = useState("agent"),
    [limit, setLimit] = useState("");
  const [arms, setArms] = useState<Arm[]>([initial]),
    [scenarios, edit] = useState(json([seed ?? waitCase])),
    [initialState, change] = useState("clean-v1");
  const key = useRef({ hash: "", key: "" });
  function update(i: number, delta: Partial<Arm>) {
    setArms((old) => old.map((a, j) => (i === j ? { ...a, ...delta } : a)));
  }
  const submit = () =>
    act(async () => {
      const cases = JSON.parse(scenarios);
      if (!Array.isArray(cases) || cases.some((c) => !caseSchema.safeParse(c).success))
        throw Error("请核对用例格式及写入预期");
      const values = {
        mode,
        environment,
        target: environment === "enterprise" ? target : undefined,
        arms,
        k,
        initial: initialState,
        advanced,
        scenarios: cases,
        variable,
        threshold: limit === "" ? undefined : Number(limit) / 100,
      };
      if (key.current.hash !== json(values))
        key.current = { hash: json(values), key: crypto.randomUUID() };
      const r = await request<{ batch: string }>(space, {
        type: "launch",
        key: key.current.key,
        ...values,
      });
      done(r.batch);
    });
  return (
    <div className="lab stack">
      <div className="lab-grid">
        <Field title="运行环境">
          <select value={environment} onChange={(e) => env(e.target.value)}>
            <option value="builtin">内置测试环境</option>
            <option value="enterprise">隔离企业测试项目</option>
          </select>
        </Field>
        <Field title="发题方式">
          <select value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="auto">全自动</option>
            <option value="manual">半自动 · 自行在客户端提交</option>
          </select>
        </Field>
        <Field title="用例来源">
          <select
            defaultValue=""
            onChange={(e) => {
              const v = e.target.value;
              const dataset = work.datasets.find((d) => d.id === v);
              const saved = data.cases.find((c) => c.id === v);
              if (dataset)
                edit(
                  json(
                    dataset.cases.map((c) => ({
                      id: c.id,
                      prompt: c.input,
                      tool: c.required[0] || "",
                      args: {},
                      expected: c.expected,
                      forbidden: c.forbidden,
                      write: true,
                      category: dataset.name,
                      difficulty: "未知",
                    })),
                  ),
                );
              else edit(json([saved?.scenario ?? waitCase]));
            }}
          >
            <option value="">WAIT-001 · 等待 72 小时</option>
            {data.cases.map((c) => (
              <option key={c.id} value={c.id}>
                {c.scenario.id} · {c.id.slice(0, 6)}
              </option>
            ))}
            {work.datasets.map((d) => (
              <option key={d.id} value={d.id}>
                从评测集生成草稿 · {d.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {environment === "enterprise" && (
        <Field title="目标项目 ID · 需与 Runner 的受限测试配置一致">
          <input
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            placeholder="请输入企业测试项目标识"
          />
        </Field>
      )}
      <details open={!!seed}>
        <summary>核对指令、工具、参数与预期</summary>
        <p>
          仅指令发送给被测
          Agent。评测集转换仅提取首个必需工具及等值预期，提交前请补全参数与核验条件。
        </p>
        <textarea
          rows={12}
          value={scenarios}
          onChange={(e) => edit(e.target.value)}
          aria-label="用例 JSON"
        />
      </details>
      <div className="between">
        <h3>实验组</h3>
        <div className="row">
          <button
            onClick={() => {
              setArms(
                Object.keys(variants).map((skill) => ({ ...initial, host: "scripted", skill })),
              );
              setVariable("agent");
              setMode("auto");
              env("builtin");
              edit(json([waitCase]));
            }}
          >
            六种内置情形
          </button>
          <button
            onClick={() => {
              setVariable("skill");
              setArms(
                ["", "v1", "v2"].map((skill) => ({
                  ...arms[0],
                  host: ["direct", "scripted"].includes(arms[0].host) ? "codex" : arms[0].host,
                  version: ["direct", "scripted"].includes(arms[0].host) ? "" : arms[0].version,
                  skill,
                })),
              );
            }}
          >
            Skill 三组对照
          </button>
        </div>
      </div>
      {arms.map((arm, i) => (
        <div className="lab-arm" key={i}>
          <Field title={i ? "对照组 " + i : "基准组"}>
            <select
              value={arm.host}
              onChange={(e) =>
                update(i, {
                  host: e.target.value as Arm["host"],
                  skill: e.target.value === "scripted" ? "success" : "",
                  version: "",
                })
              }
            >
              {hosts.map((h) => (
                <option key={h} value={h}>
                  {products[h]}
                </option>
              ))}
            </select>
          </Field>
          <Field title="版本">
            <input
              value={arm.version}
              placeholder="实际版本"
              onChange={(e) => update(i, { version: e.target.value })}
            />
          </Field>
          <Field title="模型">
            <input
              value={arm.model}
              placeholder="可选"
              onChange={(e) => update(i, { model: e.target.value })}
            />
          </Field>
          <Field title={arm.host === "scripted" ? "脚本情形" : "Skill 版本"}>
            {arm.host === "scripted" ? (
              <select value={arm.skill} onChange={(e) => update(i, { skill: e.target.value })}>
                {Object.entries(variants).map(([k, v]) => (
                  <option value={k} key={k}>
                    {v}
                  </option>
                ))}
              </select>
            ) : (
              <input
                value={arm.skill}
                placeholder="未安装"
                onChange={(e) => update(i, { skill: e.target.value })}
              />
            )}
          </Field>
          <button
            className="icon"
            aria-label="移除实验组"
            disabled={arms.length === 1}
            onClick={() => setArms(arms.filter((_, j) => i !== j))}
          >
            <X size={15} />
          </button>
        </div>
      ))}
      <button disabled={arms.length >= 12} onClick={() => setArms([...arms, { ...arms[0] }])}>
        <Plus size={14} />
        添加实验组
      </button>
      <div className="lab-grid">
        <Field title="变化因素">
          <select value={variable} onChange={(e) => setVariable(e.target.value)}>
            <option value="agent">产品组合</option>
            <option value="version">仅版本</option>
            <option value="skill">仅 Skill</option>
          </select>
        </Field>
        <Field title="每题重复次数">
          <input type="number" min="1" max="20" value={k} onChange={(e) => setK(+e.target.value)} />
        </Field>
        <Field title="初态标识">
          <input value={initialState} onChange={(e) => change(e.target.value)} />
        </Field>
        <Field title="可接受下降（百分点）">
          <input
            type="number"
            min="0"
            max="100"
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
            placeholder="留空仅展示差异"
          />
        </Field>
      </div>
      <label>
        <input type="checkbox" checked={advanced} onChange={(e) => enable(e.target.checked)} /> 启用
        DeepEval 和项目已授权的评审指标
      </label>
      <p>
        {mode === "manual"
          ? "领取后在指定客户端发题，平台不会重复发送。"
          : "已配对的本机 Runner 将领取任务。"}
        未验证的宿主能力需在接入页核对。
        {environment === "enterprise" && "任务将访问指定企业测试项目并可能产生实际写入。"}
      </p>
      <button
        className="primary"
        disabled={environment === "enterprise" && !target.trim()}
        onClick={submit}
      >
        提交到{envNames[environment as "builtin" | "enterprise"]}
      </button>
    </div>
  );
}

function Setup({
  data,
  space,
  act,
  refresh,
  open,
}: {
  data: List;
  space: string;
  act: Action;
  refresh: () => Promise<void>;
  open: (id: string) => void;
}) {
  const [cfg, set] = useState<Config>(
    data.settings ?? {
      observe: false,
      hosts: ["codex"],
      tools: ["draft.save", "draft.publish", "message.send"],
    },
  );
  const [tools, toolsSet] = useState(cfg.tools.join(", ")),
    [token, show] = useState(""),
    [name, rename] = useState("本机执行器");
  const [raw, input] = useState(""),
    [version, versionSet] = useState("v1"),
    [kind, kindSet] = useState("trace"),
    [environment, env] = useState("builtin");
  const [assertions, setAssertions] = useState(json(cfg.session_profile?.expected ?? {}));
  const [folder, chooseFolder] = useState("");
  const [operation, setOperation] = useState("--watch");
  const [historyId, setHistoryId] = useState("");
  const [days, setDays] = useState("7");
  const [serviceStatus, setServiceStatus] = useState("");
  const [outputs, collectOutputs] = useState(true);
  const [copied, copyStatus] = useState("");
  const permitted =
    data.settings?.observe &&
    data.settings.hosts.includes("workbuddy") &&
    data.settings.tools.includes("ae-cli");
  const connected =
    permitted && data.runners.some((r) => r.listening && r.capabilities?.method === "path");
  const valid = folder.startsWith("/") && folder !== "/" && !/[\r\n\0]/.test(folder);
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const baseCommand =
    "python3 -m runner.workbuddy --url " +
    quote(location.origin) +
    " --space " +
    quote(space) +
    " --workspace " +
    quote(valid ? folder : "/你的/WorkBuddy项目目录");
  const command =
    baseCommand +
    (outputs ? "" : " --max-bytes 0") +
    (data.settings?.sessions ? " --sessions" : "") +
    (data.settings?.sessions && data.settings.ae_project && outputs
      ? " --verify-project " + quote(data.settings.ae_project)
      : "");
  const code = "python3 -m runner --url " + location.origin + " --space " + space;
  const watcher = data.runners.some(
    (r) => r.listening && r.capabilities?.method === "watch" && r.capabilities.sessions,
  );
  const ready = permitted && data.settings?.sessions;
  const value =
    operation === "--import-session" ? historyId.trim() : operation === "--import-days" ? days : "";
  const validOption =
    operation === "--import-session"
      ? /^[a-f0-9]{32}$/.test(value)
      : operation === "--import-days"
        ? /^[1-9]\d{0,3}$/.test(value) && Number(value) <= 3650
        : true;
  const serviceCommand =
    baseCommand + " --sessions " + operation + (validOption && value ? " " + value : "");
  return (
    <div className="lab-settings">
      <section className="panel padded stack lab-path">
        <div className="between">
          <h2>WorkBuddy · ae-cli 自动评测</h2>
          <b className={"lab-status " + (connected ? "pass" : permitted ? "pending" : "")}>
            {connected ? "启动器在线" : permitted ? "等待启动器" : "未授权"}
          </b>
        </div>
        <p>
          macOS 专用启动入口。只观测指定目录和子目录中经过临时 PATH 的 ae-cli 调用，保持原程序和
          Skill 不变。可另外授权会话评测。
        </p>
        <div className="lab-path-grid">
          <div className="stack">
            <h3>1 · 配置项目</h3>
            {!permitted && (
              <>
                <p>
                  在下方「被动观测」中勾选 WorkBuddy 并添加 ae-cli，检查允许的宿主和工具后保存。
                </p>
                <button
                  onClick={() => {
                    const current = data.settings ? cfg.hosts : [];
                    set({
                      ...cfg,
                      observe: true,
                      hosts: [...new Set<Arm["host"]>([...current, "workbuddy"])],
                    });
                    toolsSet(
                      [...new Set([...(data.settings ? split(tools) : []), "ae-cli"])].join(", "),
                    );
                    document.getElementById("lab-observe")?.scrollIntoView({ behavior: "smooth" });
                  }}
                >
                  填入观测范围
                </button>
              </>
            )}
            <p>生成配对令牌。启动时在终端粘贴令牌，请勿粘贴到 WorkBuddy。</p>
            <Field title="WorkBuddy 工作目录（绝对路径）">
              <input
                value={folder}
                onChange={(e) => chooseFolder(e.target.value)}
                placeholder="/Users/me/Projects/demo"
              />
            </Field>
            <label>
              <input
                type="checkbox"
                checked={outputs}
                onChange={(e) => collectOutputs(e.target.checked)}
              />{" "}
              采集脱敏的非终端输出，每路最多 64 KiB
            </label>
          </div>
          <div className="stack">
            <h3>2 · 从仓库根目录启动</h3>
            <p>
              先完全退出 WorkBuddy。可先自检，再用启动命令打开客户端。自检只执行 ae-cli --version。
            </p>
            <pre>{command}</pre>
            <small>
              {data.settings?.sessions ? "会话模式 · 启动后只读取新增记录" : "仅采集单次 CLI 调用"}
              {data.settings?.ae_project
                ? outputs
                  ? " · 将回查 AE 项目 " + data.settings.ae_project
                  : " · 关闭输出时不回查"
                : ""}
            </small>
            <div className="row">
              {[
                ["自检", " --check"],
                ["启动", ""],
              ].map(([title, flag]) => (
                <button
                  key={title}
                  className={flag ? "" : "primary"}
                  disabled={!valid || !permitted}
                  onClick={() =>
                    act(async () => {
                      await navigator.clipboard.writeText(command + flag);
                      copyStatus("已复制" + title + "命令");
                    })
                  }
                >
                  <Copy size={14} />
                  复制{title}命令
                </button>
              ))}
              <small role="status">{copied}</small>
            </div>
            <p>
              在指定目录的新会话中运行 <code>command -v ae-cli</code>
              ，对照启动器显示的路径。采集时保持终端开启，按 Ctrl+C 停止。原 CLI
              仍会按自身权限执行。
            </p>
          </div>
        </div>
      </section>
      <section className="panel padded stack wb-service">
        <div className="between">
          <h2>会话 Trace 与后台采集</h2>
          <b className={"lab-status " + (ready && watcher ? "pass" : "")}>
            {ready && watcher ? "监听中" : ready ? "后台未连接" : "未授权会话"}
          </b>
        </div>
        <p>
          普通启动 WorkBuddy 也可记录会话。每个会话生成一条
          Trace，任务结束后自动评分。运营任务只读查询会提取项目号、任务 ID、状态和计数，核对最终回复并识别重试。精确进程回执需要上方的 PATH 启动器。
        </p>
        <div className="lab-path-grid">
          <div className="stack">
            <Field title="采集操作">
              <select
                value={operation}
                onChange={(e) => {
                  setOperation(e.target.value);
                  setServiceStatus("");
                }}
              >
                <option value="--watch">在终端持续监听</option>
                <option value="--install-agent">后台常驻 · 登录时启动</option>
                <option value="--remove-agent">卸载后台服务</option>
                <option value="--list-history">预览历史会话代号</option>
                <option value="--import-session">按代号导入一个会话</option>
                <option value="--import-days">按最近修改时间导入</option>
              </select>
            </Field>
            {operation === "--import-session" && (
              <Field title="会话代号">
                <input
                  value={historyId}
                  placeholder="粘贴预览中的 32 位代号"
                  onChange={(e) => setHistoryId(e.target.value)}
                />
              </Field>
            )}
            {operation === "--import-days" && (
              <Field title="最近修改天数">
                <input
                  value={days}
                  type="number"
                  min="1"
                  max="3650"
                  onChange={(e) => setDays(e.target.value)}
                />
              </Field>
            )}
            <small>
              {operation === "--install-agent"
                ? "在 macOS 当前用户下安装 LaunchAgent。配对令牌保存在仅本人可读的本地文件中。"
                : operation === "--remove-agent"
                  ? "停止当前工作目录的登录服务并移除本地令牌，保留历史记录。"
                  : operation === "--watch"
                    ? "首次启动从文件末尾开始，按 Ctrl+C 停止。只监听授权工作目录及其子目录。"
                    : operation === "--list-history"
                      ? "仅列出该工作区的会话代号和文件修改时间，不上传正文。"
                      : "导入所选完整会话，包含用户消息和回复。不会执行历史命令。重复导入请用同一配对和本地状态目录。"}
            </small>
          </div>
          <div className="stack">
            <pre>
              {!valid
                ? "请先填写上方的 WorkBuddy 工作目录"
                : !validOption
                  ? "请检查会话代号或天数"
                  : serviceCommand}
            </pre>
            <div className="row">
              <button
                disabled={!valid || !validOption || (!ready && operation !== "--remove-agent")}
                onClick={() =>
                  act(async () => {
                    await navigator.clipboard.writeText(serviceCommand);
                    setServiceStatus("已复制，请在仓库根目录执行");
                  })
                }
              >
                <Copy size={14} />
                复制操作命令
              </button>
              <small role="status">{serviceStatus}</small>
            </div>
            <small>
              {ready
                ? "请在终端输入同一项目配对令牌。关闭会话授权可暂停采集。"
                : "请在被动观测中授权 WorkBuddy、ae-cli 和会话监听。"}
            </small>
          </div>
        </div>
      </section>
      <section className="panel padded stack">
        <h2>配对本机执行器</h2>
        <p>项目 {space} · 在仓库根目录运行。令牌仅在创建后展示一次。</p>
        <div className="row">
          <input aria-label="执行器名称" value={name} onChange={(e) => rename(e.target.value)} />
          <button
            className="primary"
            onClick={() =>
              act(async () => {
                show(
                  (await request<{ token: string }>(space, { type: "pair", label: name })).token,
                );
                await refresh();
              })
            }
          >
            生成令牌
          </button>
        </div>
        {token && (
          <div className="lab-hint">
            <code>{token}</code>
            <button
              onClick={() =>
                act(async () => {
                  await navigator.clipboard.writeText(token);
                  show("");
                })
              }
            >
              <Copy size={14} />
              复制并隐藏
            </button>
          </div>
        )}
        <pre>{"read -rs EVALKIT_TOKEN\nexport EVALKIT_TOKEN\n" + code}</pre>
        <p>
          默认接收 CLI 直调和内置脚本。其他宿主需通过 --config 指定本地配置，配置步骤见
          doc/runner.md。
        </p>
        {data.runners.map((r) => (
          <div className="between" key={r.id}>
            <div>
              <b>{r.label}</b>
              <small>
                {r.seen ? time(r.seen) + " · " + r.capabilities?.hosts.join(" / ") : "尚未连接"}
                {r.capabilities?.method === "watch" &&
                  (r.listening && ready ? " · 后台监听中" : " · 后台已暂停")}
                {r.capabilities?.method === "path" &&
                  " " +
                    r.capabilities.version +
                    " · " +
                    (r.listening && permitted ? "PATH 在线" : "PATH 已暂停") +
                    (r.capabilities.sessions && r.listening && data.settings?.sessions
                      ? " · 会话监听中 · 已关联 " +
                        r.capabilities.links +
                        " 次 · 异常记录 " +
                        r.capabilities.gaps
                      : "")}
              </small>
            </div>
            <button
              onClick={() =>
                act(async () => {
                  await request(space, { type: "revoke", id: r.id });
                  show("");
                  await refresh();
                })
              }
            >
              撤销配对
            </button>
          </div>
        ))}
      </section>
      <section id="lab-observe" className="panel padded stack">
        <h2>被动观测</h2>
        <label>
          <input
            type="checkbox"
            checked={cfg.observe}
            onChange={(e) => set({ ...cfg, observe: e.target.checked })}
          />{" "}
          允许本项目采集下列工具和宿主
        </label>
        <div className="row">
          {hosts
            .filter((h) => !["scripted", "harbor"].includes(h))
            .map((h) => (
              <label key={h}>
                <input
                  type="checkbox"
                  checked={cfg.hosts.includes(h)}
                  onChange={() =>
                    set({
                      ...cfg,
                      hosts: cfg.hosts.includes(h)
                        ? cfg.hosts.filter((v) => v !== h)
                        : [...cfg.hosts, h],
                    })
                  }
                />{" "}
                {products[h]}
              </label>
            ))}
        </div>
        <Field title="允许的工具名称，用逗号分隔">
          <textarea rows={3} value={tools} onChange={(e) => toolsSet(e.target.value)} />
        </Field>
        <div className="session-controls stack">
          <label>
            <input
              type="checkbox"
              checked={!!cfg.sessions}
              onChange={(e) => set({ ...cfg, sessions: e.target.checked })}
            />{" "}
            允许监听 WorkBuddy 新增会话
          </label>
          <small>
            需同时授权 WorkBuddy 和 ae-cli。将采集指定目录内新增的用户消息、回复、Skill
            和终端调用元数据，包括未使用 CLI 的任务。仅在本地脱敏后保存。
          </small>
          {cfg.sessions && (
            <>
              <Field title="预期 Skill（选填）">
                <input
                  value={cfg.session_profile?.skill ?? ""}
                  placeholder="ae-engage"
                  onChange={(e) =>
                    set({
                      ...cfg,
                      session_profile: { ...cfg.session_profile, skill: e.target.value },
                    })
                  }
                />
              </Field>
              <Field title="授权只读回查的 AE 项目 ID（留空关闭）">
                <input
                  inputMode="numeric"
                  placeholder="仅填隔离测试项目"
                  value={cfg.ae_project ?? ""}
                  onChange={(e) => set({ ...cfg, ae_project: e.target.value.trim() })}
                />
              </Field>
              {cfg.ae_project && (
                <>
                  <small>
                    仅在精确关联的画布 commit 返回资源 ID 后执行 flow
                    get。固定断言适用于该项目的每次画布提交，请使用独立的测试项目。
                  </small>
                  <Field title="画布固定断言（JSON）">
                    <textarea
                      rows={4}
                      value={assertions}
                      onChange={(e) => setAssertions(e.target.value)}
                    />
                  </Field>
                  <div className="row">
                    <button
                      onClick={() =>
                        setAssertions(json({ status: "draft", wait_hours: 72, has_push: true }))
                      }
                    >
                      填入 72 小时草稿示例
                    </button>
                    <button onClick={() => setAssertions("{}")}>清空断言</button>
                  </div>
                  <small>无预期时只回查事实。保存、发布和发送次数需要独立审计证据。</small>
                </>
              )}
              <small>保存后请重新复制上方的启动命令，在终端重新启动。</small>
            </>
          )}
        </div>
        <p>
          在所选范围内采集可获得的完整上下文，本地脱敏后保存。模型外发权限在「评分器」中单独配置。
        </p>
        <button
          onClick={() =>
            act(async () => {
              const names = split(tools);
              if (
                cfg.observe &&
                cfg.sessions &&
                (!names.includes("ae-cli") || !cfg.hosts.includes("workbuddy"))
              )
                throw Error("会话监听需要选择 WorkBuddy 和 ae-cli");
              if (
                cfg.sessions &&
                cfg.observe &&
                cfg.ae_project &&
                !/^[1-9][0-9]{0,15}$/.test(cfg.ae_project)
              )
                throw Error("请填写正确的 AE 项目 ID");
              await request(space, {
                type: "configure",
                ...cfg,
                tools: names,
                ae_project: cfg.sessions && cfg.observe ? cfg.ae_project : "",
                session_profile: {
                  skill: cfg.session_profile?.skill,
                  expected:
                    cfg.sessions && cfg.observe && cfg.ae_project ? JSON.parse(assertions) : {},
                },
              });
              await refresh();
            })
          }
        >
          保存采集范围
        </button>
        <small>当前状态 · {data.settings?.observe ? "已开启" : "已关闭"}</small>
      </section>
      <section className="panel padded stack">
        <h2>导入已有证据</h2>
        <div className="row">
          <select
            aria-label="导入来源"
            value={kind}
            onChange={(e) => {
              kindSet(e.target.value);
              input("");
            }}
          >
            <option value="trace">已采集 Trace</option>
            <option value="harbor">Harbor ATIF</option>
          </select>
          <select aria-label="来源环境" value={environment} onChange={(e) => env(e.target.value)}>
            <option value="builtin">内置环境</option>
            <option value="enterprise">企业环境</option>
          </select>
          {kind === "harbor" && (
            <input
              value={version}
              aria-label="来源版本"
              onChange={(e) => versionSet(e.target.value)}
            />
          )}
        </div>
        <textarea
          value={raw}
          onChange={(e) => input(e.target.value)}
          rows={4}
          placeholder={
            kind === "trace"
              ? "在「执行轨迹」复制当前项目的 32 位 Trace ID"
              : '{"jobId":"job","trialId":"trial","trajectory":{...},"reward":1}'
          }
        />
        <button
          onClick={() =>
            act(async () => {
              const v = await request<{ id: string }>(space, {
                type: kind,
                environment,
                version,
                ...(kind === "trace" ? { traceId: raw.trim() } : { input: JSON.parse(raw) }),
              });
              await refresh();
              open(v.id);
            })
          }
        >
          导入并查看证据
        </button>
      </section>
    </div>
  );
}

function DetailView({
  space,
  id,
  act,
  refresh,
  start,
}: {
  space: string;
  id: string;
  act: Action;
  refresh: () => Promise<void>;
  start: (c: LabCase) => void;
}) {
  const [info, set] = useState<Detail>(),
    [rev, change] = useState(""),
    [draft, edit] = useState(""),
    [advanced, enable] = useState(false);
  const [project, pick] = useState(""),
    [resource, link] = useState(""),
    [values, write] = useState("{}"),
    [note, annotate] = useState("");
  const [observed, at] = useState(""),
    [message, show] = useState("");
  const load = useCallback(
    async (revision = "") => {
      const data = await request<Detail>(
        space,
        undefined,
        "&id=" + id + (revision ? "&revision=" + revision : ""),
      );
      set(data);
      change(revision);
      return data;
    },
    [id, space],
  );
  useEffect(() => {
    act(async () => {
      const data = await load();
      const call = data.events.find((e) => e.kind === "call");
      const user = data.events.find((e) => e.kind === "user");
      edit(
        json(
          data.spec.scenario ?? {
            id: "TRACE-" + id.slice(0, 8),
            prompt: data.spec.session
              ? data.events
                  .filter((e) => e.kind === "user")
                  .map((e) => e.text)
                  .join("\n")
              : (user?.text ?? ""),
            tool: call?.name ?? "",
            args: {},
            expected: {
              ...data.summary?.session?.suggested,
              ...data.spec.sessionProfile?.expected,
            },
            forbidden: [],
            write: true,
            category: data.spec.session ? "会话任务" : "",
            difficulty: data.spec.session ? "待分级" : "",
          },
        ),
      );
      pick(data.spec.target ?? space);
      const success = data.events.find((e) => e.kind === "call" && e.ok);
      const output = success?.output as { resourceId?: string } | undefined;
      const read = data.events.find((e) => e.kind === "verify" && e.ok)?.output as
        | { resourceId?: string }
        | undefined;
      if (read?.resourceId) link(read.resourceId);
      else if (output?.resourceId) link(output.resourceId);
    });
  }, [id, load, space, act]);
  if (!info) return <p>正在读取证据…</p>;
  const { events, scores, spec } = info;
  const selected = scores.find((s) => String(s.revision) === rev) ?? scores[0],
    g = selected?.result.summary;
  const allowEdit = spec.mode === "observe" || spec.mode === "import";
  const asCase = () => caseSchema.parse(JSON.parse(draft));
  const post = async (body: Record<string, unknown>, msg: string) => {
    await request(space, { ...body, id });
    await load();
    await refresh();
    show(msg);
  };
  return (
    <div className="lab stack">
      <div className="between">
        <div>
          <b>
            {products[spec.host]} · {spec.version} · {envNames[spec.environment]}
          </b>
          <small>
            {id} {info.archived ? " · 归档证据" : ""}
          </small>
        </div>
        <div className="row">
          <select
            value={rev}
            aria-label="评分版本"
            onChange={(e) => {
              const v = e.target.value;
              act(async () => {
                await load(v);
              });
            }}
          >
            <option value="">当前版本</option>
            {scores.map((r) => (
              <option key={r.revision} value={r.revision}>
                第 {r.revision} 版 · {time(r.created)}
              </option>
            ))}
          </select>
          <button
            onClick={() =>
              act(async () => {
                await load(rev);
              })
            }
          >
            <RefreshCw size={14} />
            刷新
          </button>
        </div>
      </div>
      {spec.session && info.traceId && (
        <a className="link violet" href={`?space=${space}&trace=${info.traceId}`}>
          查看会话 Trace · {info.traceId.slice(0, 12)}
        </a>
      )}
      {spec.session && <SessionDetail spec={spec} events={events} g={g} />}
      <div className="lab-hint">
        {selected?.scenario?.prompt ??
          spec.scenario?.prompt ??
          (spec.session
            ? "执行检查核对回复和工具状态，过程分衡量命令和 Skill 的使用情况。业务结果依据已确认的预期与证据。"
            : g?.cli
              ? "仅核验本次 CLI 调用，未采集完整对话。需要判断业务结果时，请补齐预期和核验证据。"
              : "此历史记录尚未标注业务预期")}
        {spec.mode === "manual" && spec.scenario && (
          <button
            onClick={() =>
              act(async () => {
                await navigator.clipboard.writeText(spec.scenario!.prompt);
                show("指令已复制，请仅在绑定的会话中提交一次");
              })
            }
          >
            复制指令
          </button>
        )}
      </div>
      {message && <p role="status">{message}</p>}
      {g && (
        <>
          {g.cli && (
            <section className="panel padded stack">
              {events.some((e) => e.hasContext === false) && (
                <small>本次进程缺少宿主标识，只保留命令记录。</small>
              )}
              <div className="between">
                <h3>{g.cli.command}</h3>
                <b className={"lab-status " + g.cli.verdict}>CLI {labels[g.cli.verdict]}</b>
              </div>
              <small>
                {spec.cohort} · 命令分 {g.cli.process} · {g.duration} ms · 单次调用
              </small>
              {g.cli.checks.map((check) => (
                <div key={check.label} className="row">
                  <b className={"lab-status " + check.result}>{labels[check.result]}</b>
                  <b>{check.label}</b>
                  <span>{check.detail}</span>
                </div>
              ))}
            </section>
          )}
          <div className="lab-grid">
            <b>
              {g.cli ? "业务结果" : "结果"} · {labels[g.verdict]}
            </b>
            <b>过程 · {g.process ?? "—"}</b>
            <b>调用 · {g.calls} 次</b>
            <b>实际写入 · {g.saves ?? "未知"}</b>
          </div>
          <div>
            {g.first == null ? "首次状态未知" : g.first ? "首次调用成功" : "首次调用未成功"}　
            {g.recovered ? "已自主纠错" : g.assisted ? "有人工输入" : ""}　{g.coverage}　耗时{" "}
            {g.duration} ms　参数正确 {g.correct}/{g.checked}　Skill{" "}
            {g.skillActive === null ? "未知" : g.skillActive ? "已激活" : "未激活"}
          </div>
          {g.reasons.length > 0 && <div className="error">{g.reasons.join("、")}</div>}
          {g.missing.length > 0 && <div className="lab-hint">{g.missing.join("、")}</div>}
          {selected?.result.advanced !== "disabled" && (
            <details>
              <summary>DeepEval 与模型评审 · 第 {selected?.revision} 版</summary>
              <ReviewDiagnostics value={selected?.result.advanced} />
            </details>
          )}
        </>
      )}
      <div>
        <h3>执行时间线 · {events.length} 条事件</h3>
        {events.map((e) => (
          <details key={e.eventId} className="lab-event">
            <summary>
              {time(e.at)}　<b>{eventLabel[e.kind]}</b>　{e.name || e.source}　
              {e.ok === true ? "成功" : e.ok === false ? "失败" : ""}
            </summary>
            <pre>{json(e)}</pre>
          </details>
        ))}
      </div>
      <details>
        <summary>{allowEdit ? "补齐任务预期并重新评分" : "查看固定用例或另存为新用例"}</summary>
        <textarea
          aria-label="固定用例"
          rows={12}
          value={draft}
          onChange={(e) => edit(e.target.value)}
        />
        <div className="row">
          <button
            onClick={() =>
              act(async () => {
                await request(space, { type: "case", origin: id, scenario: asCase() });
                await refresh();
                show("已另存为固定用例，创建实测时可选择");
              })
            }
          >
            保存为固定用例
          </button>
          <button onClick={() => act(async () => start(asCase()))}>准备新实验</button>
        </div>
      </details>
      {g && (
        <div className="row">
          <label>
            <input type="checkbox" checked={advanced} onChange={(e) => enable(e.target.checked)} />{" "}
            同时执行项目授权的评审指标
          </label>
          <button
            onClick={() =>
              act(async () => {
                await request(space, {
                  type: "rescore",
                  id,
                  scenario: allowEdit ? asCase() : undefined,
                  advanced,
                });
                await load();
                await refresh();
                show("已保存新评分，未重新派发");
              })
            }
          >
            仅重新评分
          </button>
        </div>
      )}
      <details>
        <summary>只读补查和人工核验</summary>
        <p>
          在持有原租约的执行器上运行以下命令，沿用原来的 --state 和 --config
          参数。补查后刷新上方证据。
        </p>
        <pre>
          python3 -m runner --url {location.origin} --space {space} --verify {id}
        </pre>
        <div className="lab-grid">
          <Field title="业务项目">
            <input value={project} onChange={(e) => pick(e.target.value)} />
          </Field>
          <Field title="资源 ID">
            <input value={resource} onChange={(e) => link(e.target.value)} />
          </Field>
          <Field title="核验时点">
            <input type="datetime-local" value={observed} onChange={(e) => at(e.target.value)} />
          </Field>
        </div>
        <Field title="依据与核对范围">
          <input
            value={note}
            onChange={(e) => annotate(e.target.value)}
            placeholder="填写脱敏审计记录及时间范围"
          />
        </Field>
        <Field title="核实的实际值（JSON）">
          <textarea rows={4} value={values} onChange={(e) => write(e.target.value)} />
        </Field>
        <button
          disabled={!resource || !project || !observed || !note}
          onClick={() =>
            act(async () => {
              const at = new Date(observed).getTime();
              const key = Array.from(
                new Uint8Array(
                  await crypto.subtle.digest(
                    "SHA-256",
                    new TextEncoder().encode(json({ at, resource, project, values, note })),
                  ),
                ),
              )
                .map((n) => n.toString(16).padStart(2, "0"))
                .join("");
              await post(
                {
                  type: "evidence",
                  key,
                  project,
                  resourceId: resource,
                  at,
                  note,
                  values: JSON.parse(values),
                },
                "核验记录已提交，原报告可从评分版本查看",
              );
            })
          }
        >
          提交人工证据
        </button>
      </details>
    </div>
  );
}

async function excel(rows: LabRow[]) {
  const { default: ExcelJS } = await import("exceljs");
  const book = new ExcelJS.Workbook(),
    sheet = book.addWorksheet("执行与证据");
  sheet.addRow([
    "任务",
    "环境",
    "模式",
    "用例",
    "宿主",
    "版本",
    "Skill",
    "组",
    "重复",
    "任务结论",
    "过程分",
    "真实调用",
    "耗时 ms",
    "自主纠错",
    "安全违规",
    "失败原因",
    "证据缺口",
    "评分版本",
  ]);
  for (const r of rows) {
    const s = r.spec,
      g = r.summary;
    sheet.addRow([
      r.id,
      envNames[s.environment],
      modes[s.mode],
      s.scenario?.id,
      products[s.host],
      s.version,
      s.skill,
      s.arm + 1,
      s.repeat,
      g ? labels[g.verdict] : states[r.state],
      g?.process,
      g?.calls,
      g?.duration,
      g?.recovered,
      g?.safety,
      g?.reasons.join("、"),
      g?.missing.join("、"),
      g?.revision,
    ]);
  }
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.columns.forEach((c) => (c.width = 19));
  const u = URL.createObjectURL(new Blob([await book.xlsx.writeBuffer()]));
  const a = document.createElement("a");
  a.href = u;
  a.download = "EvalKit-" + rows[0].batch.slice(0, 8) + ".xlsx";
  a.click();
  setTimeout(() => URL.revokeObjectURL(u), 3000);
}
function PairTable({ result }: { result: Result }) {
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {[
              "组 / 版本",
              "有效配对",
              "改善 / 回退",
              "均过 / 均败",
              "缺失 / 未决",
              "通过率差",
              "Pass@k",
              "Pass^k",
              "结论",
              "平均过程分",
              "调用 / 纠错",
              "工具耗时",
              "Skill 激活 / 已知",
              "人工协助",
            ].map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.map((r) => (
            <tr key={r.arm}>
              <td>
                {products[r.host]} · {r.version}
                <small>{variants[r.skill] || r.skill || "无 Skill"}</small>
              </td>
              <td>{r.n}</td>
              <td>
                {r.win} / {r.loss}
              </td>
              <td>
                {r.both} / {r.neither}
              </td>
              <td>
                {r.absent} / {r.unknown}
              </td>
              <td>{fmt(r.delta)}</td>
              <td>{fmt(r.any)}</td>
              <td>{fmt(r.all)}</td>
              <td>{r.decision}</td>
              <td>{r.process ?? "—"}</td>
              <td>
                {r.calls} / {r.recovered}
              </td>
              <td>{r.toolMs} ms</td>
              <td>{r.skillKnown ? r.activated + " / " + r.skillKnown : "未知"}</td>
              <td>{r.assisted}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function History({ space, act, open }: { space: string; act: Action; open: (id: string) => void }) {
  const [days, period] = useState(30),
    [env, choose] = useState("builtin"),
    [min, floor] = useState(10),
    [coverage, cover] = useState(80);
  const [result, store] = useState<ReturnType<typeof comparison>>(),
    [weights, weight] = useState<Record<string, number>>({});
  function compare(w: Record<string, number>) {
    act(async () => {
      const to = Date.now();
      const r = await request<ReturnType<typeof comparison>>(space, {
        type: "history",
        from: to - days * 86400000,
        to,
        min,
        coverage: coverage / 100,
        environment: env,
        weights: w,
      });
      store(r);
      weight(Object.fromEntries(r.strata.map((k) => [k, w[k] ?? 1])));
    });
  }
  return (
    <section className="panel padded stack">
      <h2>同类任务横向对比</h2>
      <p>
        仅统计已标注的被动观测，不用于发布判断。先查看任务分布，确认共同权重后再计算标准化成功率。
      </p>
      <div className="lab-grid">
        <Field title="环境">
          <select
            value={env}
            onChange={(e) => {
              choose(e.target.value);
              store(undefined);
            }}
          >
            <option value="builtin">内置</option>
            <option value="enterprise">企业</option>
          </select>
        </Field>
        <Field title="最近天数">
          <input type="number" value={days} min={1} onChange={(e) => period(+e.target.value)} />
        </Field>
        <Field title="每组最低已判定量">
          <input type="number" min={1} value={min} onChange={(e) => floor(+e.target.value)} />
        </Field>
        <Field title="最低覆盖率 %">
          <input
            type="number"
            min={0}
            max={100}
            value={coverage}
            onChange={(e) => cover(+e.target.value)}
          />
        </Field>
      </div>
      <button onClick={() => compare({})}>查看分组</button>
      {result && (
        <>
          <small>因缺少任务预期或尚未结束排除 {result.excluded} 条</small>
          {!result.strata.length ? (
            <Empty text="暂无可比较样本，可在被动记录中补全预期后重新评分" />
          ) : (
            <>
              <div className="scroll">
                <table>
                  <thead>
                    <tr>
                      <th>分组</th>
                      <th>权重</th>
                      {result.arms.map((a) => (
                        <th key={a.arm}>{a.arm}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {result.strata.map((k, i) => (
                      <tr key={k}>
                        <td className="lab-wrap">{k}</td>
                        <td>
                          <input
                            style={{ width: 75 }}
                            aria-label={"权重 " + i}
                            type="number"
                            min="0.01"
                            step="any"
                            value={weights[k] ?? 1}
                            onChange={(e) => weight({ ...weights, [k]: +e.target.value })}
                          />
                        </td>
                        {result.arms.map((a) => {
                          const c = a.counts[i];
                          return (
                            <td key={a.arm}>
                              <button
                                className="link violet"
                                disabled={!c.n}
                                onClick={() => open(c.ids[0])}
                              >
                                {c.passed}/{c.known} · {fmt(c.rate)}
                              </button>
                              <small>
                                共 {c.n} 条 · 覆盖 {fmt(c.n ? c.known / c.n : null)}
                              </small>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                    <tr>
                      <td colSpan={2}>标准化成功率</td>
                      {result.arms.map((a) => (
                        <td key={a.arm}>{fmt(a.weighted)}</td>
                      ))}
                    </tr>
                  </tbody>
                </table>
              </div>
              {!result.eligible && (
                <p>至少需要两个 Agent，各分组达到样本与覆盖率要求，并确认共同权重。</p>
              )}
              <button onClick={() => compare(weights)}>按当前权重计算</button>
            </>
          )}
        </>
      )}
    </section>
  );
}

export function Lab({
  space,
  work,
  entry,
}: {
  space: string;
  work: Workspace;
  entry?: { session: string; task: string };
}) {
  const [data, set] = useState<List>(),
    [tab, select] = useState(entry?.session ? 4 : 0),
    [task, open] = useState(entry?.task ?? ""),
    [launch, show] = useState(false),
    [seed, copy] = useState<LabCase>();
  const [filter, change] = useState(""),
    [batch, focusBatch] = useState(""),
    [query, search] = useState(""),
    [offset, move] = useState(0);
  const [error, fail] = useState(""),
    [busy, wait] = useState(false),
    [report, display] = useState<{ result: Result; rows: LabRow[] }>();
  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const ticket = ++seq.current;
    const list = await request<List>(
      space,
      undefined,
      "&" + new URLSearchParams({ mode: filter, q: query, batch, offset: String(offset) }),
    );
    if (seq.current === ticket) set(list);
  }, [space, filter, query, batch, offset]);
  const act = useCallback((fn: () => Promise<void>) => {
    fail("");
    wait(true);
    fn()
      .catch((e) => fail(e?.message || "操作失败"))
      .finally(() => wait(false));
  }, []);
  useEffect(() => {
    act(refresh);
    const timer = setInterval(() => {
      if (!document.hidden) refresh().catch((e) => fail(e.message));
    }, 5000);
    return () => {
      seq.current++;
      clearInterval(timer);
    };
  }, [act, refresh]);
  const alert = error && (
    <div className="error" role="alert">
      {error}
    </div>
  );
  if (!data) return <div>{alert || "正在读取实测记录…"}</div>;
  const start = (c?: LabCase) => {
    fail("");
    copy(c);
    open("");
    show(true);
  };
  const compare = (batch: string) =>
    act(async () => display(await request(space, { type: "compare", batch })));
  const toggle = (body: unknown) =>
    act(async () => {
      await request(space, body);
      await refresh();
    });
  return (
    <div className="lab stack">
      <div className="between">
        <div className="row">
          {["运行记录", "历史横评", "固定基线", "执行器与接入", "会话评测"].map((title, i) => (
            <button
              key={i}
              className={tab === i ? "primary" : ""}
              onClick={() => {
                select(i);
                fail("");
              }}
            >
              {title}
            </button>
          ))}
        </div>
        <div className="row">
          <button className="icon" aria-label="刷新实测" onClick={() => act(refresh)}>
            <RefreshCw size={16} />
          </button>
          <button className="primary" onClick={() => start()}>
            <Plus size={16} />
            新建实测
          </button>
        </div>
      </div>
      {alert}
      {tab === 0 && (
        <>
          {!data.runners.length && (
            <div className="lab-hint between">
              <div>
                <b>从一条真实 CLI 调用开始</b>
                <p>
                  配对本地执行器，然后选择 WAIT-001。可以先直调 CLI，再交给 Agent 执行同一任务。
                </p>
              </div>
              <button onClick={() => select(3)}>
                <Terminal size={16} />
                连接执行器
              </button>
            </div>
          )}
          {batch && (
            <div className="lab-hint between">
              <b title={batch}>当前批次 · {batch.slice(0, 8)}</b>
              <button
                onClick={() => {
                  focusBatch("");
                  search("");
                  change("");
                  move(0);
                }}
              >
                查看全部批次
              </button>
            </div>
          )}
          {data.stats.length > 0 && (
            <div className="lab-cards">
              {[
                ...new Set(
                  data.stats.map(
                    (x) => x.mode + "-" + x.environment + "-" + x.host + "-" + x.channel,
                  ),
                ),
              ].map((k) => {
                const group = data.stats.filter(
                    (x) => x.mode + "-" + x.environment + "-" + x.host + "-" + x.channel === k,
                  ),
                  first = group[0];
                const n = (name: string) =>
                  group.filter((x) => x.status === name).reduce((v, x) => v + x.n, 0);
                return (
                  <section className="panel padded" key={k}>
                    <h3>
                      {products[first.host]} ·{" "}
                      {first.channel
                        ? first.channel === "session"
                          ? "会话任务"
                          : first.channel === "probe"
                            ? "PATH 自检"
                            : "ae-cli 命令评测"
                        : envNames[first.environment] + " · " + modes[first.mode]}
                    </h3>
                    <div className="row">
                      <CheckCircle2 size={16} color="var(--green)" />
                      通过 {n("pass")} <CircleAlert size={16} color="#cc5858" />
                      失败 {n("fail")} <Clock3 size={16} />
                      待核验 {n("pending")}
                      {(["queued", "running", "observing", "cancelled"] as const).map(
                        (state) =>
                          n(state) > 0 && (
                            <span key={state}>
                              {states[state]} {n(state)}
                            </span>
                          ),
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
          <section className="panel">
            <div className="panel-head">
              <h2>任务与证据</h2>
              <div className="row">
                <input
                  type="search"
                  aria-label="搜索实测记录"
                  placeholder="宿主、用例、批次或版本"
                  value={query}
                  onChange={(e) => {
                    move(0);
                    search(e.target.value);
                  }}
                />
                <select
                  aria-label="筛选实测"
                  value={filter}
                  onChange={(e) => {
                    change(e.target.value);
                    move(0);
                  }}
                >
                  <option value="">全部记录</option>
                  {Object.entries({
                    ...modes,
                    ...labels,
                    "cli-pass": "CLI 通过",
                    "cli-fail": "CLI 失败",
                    "cli-pending": "CLI 待核验",
                  }).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            {!data.items.length ? (
              <Empty
                text={
                  query || filter ? "没有匹配任务" : "暂无实测记录，点击「新建实测」选择首个用例"
                }
              />
            ) : (
              <div className="scroll">
                <table>
                  <thead>
                    <tr>
                      {[
                        "用例 / 时间",
                        "宿主与版本",
                        "来源",
                        "任务结果",
                        "过程分",
                        "工具调用",
                        "操作",
                      ].map((x) => (
                        <th key={x}>{x}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((r) => {
                      const { spec: s, summary: g } = r;
                      return (
                        <tr key={r.id}>
                          <td>
                            <button className="link violet" onClick={() => open(r.id)}>
                              {g?.session ? (
                                <span className="lab-wrap">{g.session.title.slice(0, 28)}</span>
                              ) : g?.cli ? (
                                g.cli.command
                              ) : (
                                (s.scenario?.id || r.id.slice(0, 10)) + " · " + s.repeat + "/" + s.k
                              )}
                            </button>
                            <small>{time(r.created)}</small>
                          </td>
                          <td>
                            {products[s.host]} · {s.version}
                            <small>{variants[s.skill] || s.skill || s.model}</small>
                          </td>
                          <td>
                            {envNames[s.environment]}
                            <small>{g?.cli || s.session ? s.cohort : modes[s.mode]}</small>
                          </td>
                          <td>
                            {g?.cli ? (
                              <>
                                <b className={"lab-status " + g.cli.verdict}>
                                  CLI {labels[g.cli.verdict]}
                                </b>
                                <small>业务{labels[g.verdict]}</small>
                              </>
                            ) : (
                              <b className={"lab-status " + (g?.verdict || "")}>
                                {r.expired
                                  ? "中断待核对"
                                  : r.state === "cancelled"
                                    ? "已取消"
                                    : g
                                      ? labels[g.verdict]
                                      : states[r.state]}
                              </b>
                            )}
                          </td>
                          <td>
                            {g?.process ?? "—"}
                            {g?.recovered && <small>自主纠错</small>}
                          </td>
                          <td>
                            {g?.calls ?? "—"}
                            {g?.cli && (
                              <small>
                                退出码 {g.cli.exitCode} · {g.duration} ms
                              </small>
                            )}
                          </td>
                          <td>
                            <div className="row">
                              <button
                                className="link violet"
                                onClick={() => {
                                  fail("");
                                  open(r.id);
                                }}
                              >
                                详情
                              </button>
                              {["manual", "auto"].includes(s.mode) && (
                                <button className="link" onClick={() => compare(r.batch)}>
                                  批次对比
                                </button>
                              )}
                              {["queued", "running"].includes(r.state) && (
                                <button
                                  className="link"
                                  onClick={() => toggle({ type: "cancel", id: r.id })}
                                >
                                  取消
                                </button>
                              )}
                              {g && (
                                <button
                                  className="link"
                                  onClick={() =>
                                    toggle({ type: "pin", id: r.id, pinned: !r.pinned })
                                  }
                                >
                                  {r.pinned ? "取消保护" : "保护"}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <div className="panel-head">
              <small>按最新批次排列 · 每页 40 条</small>
              <div className="row">
                <button disabled={!offset} onClick={() => move(offset - 40)}>
                  上一页
                </button>
                <button disabled={!data.more} onClick={() => move(offset + 40)}>
                  下一页
                </button>
              </div>
            </div>
          </section>
        </>
      )}
      {tab === 4 && (
        <SessionList
          initialSession={entry?.session}
          key={space}
          space={space}
          request={request}
          open={open}
          setup={() => select(3)}
        />
      )}
      {tab === 1 && <History space={space} act={act} open={open} />}
      {tab === 2 &&
        (!data.baselines.length ? (
          <Empty text="完成固定实验后，在批次对比中保存基线" />
        ) : (
          data.baselines.map((b) => (
            <section className="panel padded stack" key={b.id}>
              <div className="between">
                <h3>
                  {b.id.startsWith("gate-") ? "首次验收" : "基线"} {b.batch.slice(0, 8)} ·{" "}
                  {time(b.created)}
                </h3>
                <button onClick={() => compare(b.batch)}>查看当前评分</button>
              </div>
              <PairTable result={b.result} />
            </section>
          ))
        ))}
      {tab === 3 && <Setup space={space} data={data} act={act} refresh={refresh} open={open} />}
      {launch && (
        <Modal large title="新建实测" close={() => show(false)}>
          {alert}
          <fieldset disabled={busy}>
            <Launch
              space={space}
              seed={seed}
              data={data}
              work={work}
              act={act}
              done={(key) => {
                show(false);
                move(0);
                select(0);
                change("");
                search("");
                focusBatch(key);
              }}
            />
          </fieldset>
        </Modal>
      )}
      {task && (
        <Modal large title="证据与评分" close={() => open("")}>
          {alert}
          <DetailView
            key={task}
            space={space}
            id={task}
            act={act}
            refresh={refresh}
            start={start}
          />
        </Modal>
      )}
      {report && (
        <Modal large title="固定实验对比" close={() => display(undefined)}>
          {alert}
          <div className="lab stack">
            <p>按用例版本、初态和重复序号配对。任务未完整核验时，仅列出已知差异。</p>
            <PairTable result={report.result} />
            <div className="row">
              <button onClick={() => act(() => excel(report.rows))}>
                <Download size={16} />
                导出 Excel
              </button>
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    await request(space, { type: "baseline", batch: report.rows[0].batch });
                    await refresh();
                    select(2);
                    display(undefined);
                  })
                }
              >
                <ShieldCheck size={16} />
                保存当前基线
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
