import { useState, type FormEvent } from "react";
import { Plus, Copy, KeyRound, Users, ListChecks, Trash2 } from "lucide-react";
import {
  type Board,
  type Standard,
  type Dimension,
  type Assignment,
  assignment,
} from "../lib/expert";
import { useRead, request } from "./requests";
import { Modal } from "./shared";

export function defaultAssignment(mode: Assignment["mode"] = "expert"): Assignment {
  return { mode, standardId: "", reviewers: [], sample: "all", count: 1 };
}
export function AssignmentFields({
  space,
  value,
  onChange,
  total,
}: {
  space: string;
  value: Assignment;
  onChange: (a: Assignment) => void;
  total: number;
}) {
  const { data, status } = useRead<Board>(space, "&view=expertBoard");
  const patch = (next: Partial<Assignment>) => onChange({ ...value, ...next });
  const active = data?.standards.find((x) => x.id === value.standardId);
  return (
    <div className="ex-assign ex-stack">
      {status}
      <label>
        专家评分标准
        <select
          required
          value={value.standardId}
          onChange={(e) => patch({ standardId: e.target.value })}
        >
          <option value="">选择标准与版本</option>
          {data?.standards.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} · v{s.version}
            </option>
          ))}
        </select>
      </label>
      {active && (
        <small>
          {active.dimensions.map((d) => d.title + (d.required ? "（必过）" : "")).join(" · ")}
        </small>
      )}
      {data && (!data.standards.length || !data.people.length) && (
        <p className="notice">请先在「专家评测 → 成员与标准」添加专家并创建标准。</p>
      )}
      <div>
        <b>独立评审人</b>　<small>每人评审同一批样本，最多 6 人</small>
      </div>
      <div className="ex-chips">
        {data?.people.map((p) => {
          const chosen = value.reviewers.includes(p.id);
          return (
            <label className="ex-check" key={p.id}>
              <input
                type="checkbox"
                checked={chosen}
                disabled={!chosen && value.reviewers.length >= 6}
                onChange={() => {
                  const reviewers = chosen
                    ? value.reviewers.filter((x) => x !== p.id)
                    : [...value.reviewers, p.id];
                  patch({
                    reviewers,
                    arbiter:
                      reviewers.length > 1 && p.id !== value.arbiter ? value.arbiter : undefined,
                  });
                }}
              />
              {p.name}
            </label>
          );
        })}
      </div>
      {value.reviewers.length > 1 && (
        <label>
          争议仲裁人
          <select
            required
            value={value.arbiter || ""}
            onChange={(e) => patch({ arbiter: e.target.value || undefined })}
          >
            <option value="">选择一位未参与盲评的专家</option>
            {data?.people
              .filter((p) => !value.reviewers.includes(p.id))
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
        </label>
      )}
      {value.mode === "mixed" && (
        <div className="ex-cols">
          <label>
            复核范围
            <select
              value={value.sample}
              onChange={(e) => patch({ sample: e.target.value as Assignment["sample"] })}
            >
              <option value="all">全量</option>
              <option value="random">随机抽样</option>
              <option value="risk">失败优先，其余随机</option>
            </select>
          </label>
          {value.sample !== "all" && (
            <label>
              每份报告抽取次数
              <input
                type="number"
                value={value.count || ""}
                min={1}
                max={total}
                required
                onChange={(e) => patch({ count: Number(e.target.value) })}
              />
            </label>
          )}
        </div>
      )}
      <small>
        每份报告分配 {value.sample === "all" ? total : value.count} 条 × {value.reviewers.length}{" "}
        人。
        {value.mode === "mixed"
          ? "人机均通过才判通过，抽样结论仅代表已评部分。"
          : "以专家结论为准，自动检查独立保留。"}
        提交后名单固定。
      </small>
    </div>
  );
}
export function checkAssignment(a: Assignment, total: number) {
  if (!a.standardId || !a.reviewers.length) throw Error("请选择标准和评审人");
  if (a.sample !== "all" && a.count > total) throw Error("抽样数超过执行总数");
  const parsed = assignment.safeParse(a.sample === "all" ? { ...a, count: 1 } : a);
  if (!parsed.success) throw Error(parsed.error.issues[0].message);
  return parsed.data;
}
const blank = (): Dimension => ({
  title: "",
  guide: "",
  required: true,
  source: "none",
  match: "",
  threshold: 75,
});
function StandardForm({
  space,
  prior,
  close,
  saved,
}: {
  space: string;
  prior?: Standard;
  close: () => void;
  saved: () => void;
}) {
  const [dims, setDims] = useState(prior?.dimensions || [blank()]);
  const [name, setName] = useState(prior?.name || ""),
    [error, fail] = useState(""),
    [busy, setBusy] = useState(false);
  const update = (i: number, d: Partial<Dimension>) =>
    setDims(dims.map((v, j) => (i === j ? { ...v, ...d } : v)));
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await request(space, "", {
        type: "expertStandard",
        name,
        previous: prior?.id,
        dimensions: dims,
      });
      saved();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={prior ? "修订专家标准" : "新建专家标准"} close={close} large>
      <form className="ex ex-stack" onSubmit={save}>
        <label>
          标准名称
          <input
            required
            disabled={!!prior}
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如 · 经营分析报告"
          />
        </label>
        <small>
          每一项独立判断。必过项决定结论，诊断项只用于分析。保存后生成 v{(prior?.version ?? 0) + 1}
          ，不影响历史任务。
        </small>
        {dims.map((d, i) => (
          <section key={i} className="ex-box ex-stack">
            <div className="between">
              <b>维度 {i + 1}</b>
              <button
                type="button"
                className="icon"
                disabled={dims.length === 1}
                aria-label={"移除维度 " + (i + 1)}
                onClick={() => setDims(dims.filter((_, j) => i !== j))}
              >
                <Trash2 size={15} />
              </button>
            </div>
            <div className="ex-cols">
              <label>
                维度名称
                <input
                  required
                  maxLength={80}
                  value={d.title}
                  onChange={(e) => update(i, { title: e.target.value })}
                  placeholder="结论有数据支持"
                />
              </label>
              <label>
                判定要求
                <select
                  value={d.required ? "yes" : "no"}
                  onChange={(e) => update(i, { required: e.target.value === "yes" })}
                >
                  <option value="yes">必过项</option>
                  <option value="no">诊断项</option>
                </select>
              </label>
            </div>
            <label>
              判断依据
              <textarea
                required
                maxLength={800}
                value={d.guide}
                onChange={(e) => update(i, { guide: e.target.value })}
                placeholder="描述通过和不通过的边界，以及哪些情况证据不足。"
              />
            </label>
            <div className="ex-cols">
              <label>
                人机对照来源
                <select
                  value={d.source}
                  onChange={(e) => update(i, { source: e.target.value as Dimension["source"] })}
                >
                  <option value="none">仅专家判断</option>
                  <option value="rule">同名规则检查项</option>
                  <option value="judge">LLM Judge 维度</option>
                </select>
              </label>
              {d.source !== "none" && (
                <label>
                  匹配名称
                  <input
                    value={d.match}
                    maxLength={150}
                    placeholder={
                      d.source === "rule" ? "如 status，默认同维度名称" : "默认与维度名称一致"
                    }
                    onChange={(e) => update(i, { match: e.target.value })}
                  />
                </label>
              )}
              {d.source === "judge" && (
                <label>
                  维度及格线（百分制）
                  <input
                    type="number"
                    required
                    min={1}
                    max={100}
                    value={d.threshold || ""}
                    onChange={(e) => update(i, { threshold: Number(e.target.value) })}
                  />
                </label>
              )}
            </div>
          </section>
        ))}
        <button
          type="button"
          disabled={dims.length >= 12}
          onClick={() => setDims([...dims, blank()])}
        >
          <Plus size={15} />
          添加维度
        </button>
        {error && (
          <div role="alert" className="error">
            {error}
          </div>
        )}
        <div className="actions">
          <button type="button" onClick={close}>
            取消
          </button>
          <button className="primary" disabled={busy}>
            保存专家标准
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function ExpertSetup({
  space,
  data,
  reload,
}: {
  space: string;
  data: Board;
  reload: () => void;
}) {
  const [editing, edit] = useState<Standard | "new">(),
    [name, setName] = useState(""),
    [error, fail] = useState(""),
    [busy, lock] = useState(false);
  const [secret, show] = useState<{ name: string; key: string }>(),
    [copied, copy] = useState(false);
  async function member(id?: string) {
    if (id && !confirm("旧评审码将立即失效，确认重置？")) return;
    lock(true);
    fail("");
    try {
      const r = await request<{ key: string }>(
        space,
        "",
        id ? { type: "expertRotate", id } : { type: "expertPerson", name },
      );
      show({ name: id ? data.people.find((x) => x.id === id)!.name : name, key: r.key });
      copy(false);
      setName("");
      reload();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      lock(false);
    }
  }
  return (
    <div className="ex-split">
      <section className="panel padded ex-stack">
        <div className="row">
          <Users size={18} />
          <h2>专家成员</h2>
          <small>{data.people.length} 人</small>
        </div>
        <p>使用本机独立评审入口。多人盲评请额外添加一位仲裁人。</p>
        <form
          className="ex-add"
          onSubmit={(e) => {
            e.preventDefault();
            void member();
          }}
        >
          <input
            aria-label="专家姓名"
            required
            maxLength={80}
            placeholder="姓名或别名"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button disabled={busy || !name.trim()}>添加专家</button>
        </form>
        {error && <div className="error">{error}</div>}
        {data.people.map((p) => (
          <div className="between ex-line" key={p.id}>
            <b>{p.name}</b>
            <button disabled={busy} className="link" onClick={() => member(p.id)}>
              <KeyRound size={14} />
              重置评审码
            </button>
          </div>
        ))}
      </section>
      <section className="panel padded ex-stack">
        <div className="between">
          <h2>
            <ListChecks size={18} /> 专家评分标准
          </h2>
          <button className="primary" onClick={() => edit("new")}>
            <Plus size={15} />
            新建专家标准
          </button>
        </div>
        {!data.standards.length && (
          <p>
            将任务要求拆成可以回答「通过、不通过、无法判断」的检查项。也可将它们与规则或 Judge
            维度对应。
          </p>
        )}
        {data.standards.map((s, i) => (
          <details key={s.id} className="ex-box">
            <summary>
              <b>
                {s.name} · v{s.version}
              </b>
              　{s.dimensions.length} 项
            </summary>
            {s.dimensions.map((d) => (
              <p key={d.title}>
                <b>
                  {d.title} · {d.required ? "必过" : "诊断"}
                </b>
                　{d.guide}
                <br />
                <small>
                  {d.source === "none"
                    ? "仅专家判断"
                    : (d.source === "judge" ? "Judge" : "规则") +
                      " · " +
                      (d.match || d.title) +
                      (d.source === "judge" ? " ≥ " + d.threshold : "")}
                </small>
              </p>
            ))}
            {!data.standards.slice(0, i).some((x) => x.name === s.name) && (
              <button onClick={() => edit(s)}>修订为新版本</button>
            )}
          </details>
        ))}
      </section>
      {editing && (
        <StandardForm
          space={space}
          prior={editing === "new" ? undefined : editing}
          saved={() => {
            edit(undefined);
            reload();
          }}
          close={() => edit(undefined)}
        />
      )}
      {secret && (
        <Modal title={"保存评审码 · " + secret.name} close={() => show(undefined)}>
          <div className="ex ex-stack">
            <p>
              仅显示一次，请私下交给本人。评审人可在本机「我的待评」或独立入口使用，丢失后需重置。
            </p>
            <code className="ex-key">{secret.key}</code>
            <p>独立入口</p>
            <code>{location.origin + location.pathname + "#expert-inbox/" + space}</code>
            <div className="actions">
              <button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(secret.key);
                    copy(true);
                  } catch {
                    alert("请手动选中评审码复制");
                  }
                }}
              >
                <Copy size={14} />
                {copied ? "已复制" : "复制评审码"}
              </button>
              <button className="primary" onClick={() => show(undefined)}>
                已保存
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
