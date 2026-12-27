import { useState } from "react";
import { ArrowRight, LockKeyhole, LogOut, RefreshCw } from "lucide-react";
import {
  unanimous,
  verdicts,
  verdictName,
  type Ballot,
  type DeskItem,
  type Inbox,
  type Verdict,
} from "../lib/expert";
import { request } from "./requests";

export function Votes({ votes }: { votes: Ballot[] }) {
  return (
    <div className="ex-stack">
      {votes.map((v, j) => (
        <div key={j} className="ex-box">
          <b>评审 {j + 1}</b>　
          {v.labels.map((l, i) => (
            <span className={"ex-mark " + l} key={i}>
              {i + 1} · {verdictName[l]}
            </span>
          ))}
          {v.note && <p className="ex-note">{v.note}</p>}
        </div>
      ))}
    </div>
  );
}
function Evidence({ item }: { item: DeskItem }) {
  const {
    input,
    reference,
    outcome,
    trace,
    traceMeta,
    error,
    expected,
    required,
    forbidden,
    operators,
    trajectory,
  } = item.evidence;
  const fields = (values: Record<string, unknown>) => (
    <dl className="ex-fields">
      {Object.entries(values).map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd className="ex-note">
            {typeof value === "string" ? "“" + value + "”" : JSON.stringify(value)}
          </dd>
        </div>
      ))}
    </dl>
  );
  return (
    <section className="panel padded ex-stack">
      <h2>任务输入</h2>
      <div className="ex-note">{input}</div>
      <h2>预期与约束</h2>
      {reference && <div className="ex-note">{reference}</div>}
      {Object.keys(expected).length > 0 && fields(expected)}
      {required.length > 0 && <div>必需工具　{required.join("、")}</div>}
      {forbidden.length > 0 && <div>禁用工具　{forbidden.join("、")}</div>}
      {!!(operators || trajectory) && (
        <details open>
          <summary>字段与路径约束</summary>
          <pre>{JSON.stringify({ operators, trajectory }, null, 2)}</pre>
        </details>
      )}
      <h2>实际输出</h2>
      {error && <div className="error">{error}</div>}
      {Object.keys(outcome).length ? fields(outcome) : <p>未记录输出字段</p>}
      <h2>执行链路 · {trace.length} 步</h2>
      {traceMeta && (
        <details>
          <summary>轨迹采集信息</summary>
          <pre>{JSON.stringify(traceMeta, null, 2)}</pre>
        </details>
      )}
      {!trace.length && <p>未记录工具调用</p>}
      {trace.map(({ tool, ok, args, result, evidence }, i) => (
        <details key={i}>
          <summary>
            {i + 1}. {tool}　
            <span className={"ex-mark " + (ok ? "pass" : "fail")}>
              {ok ? "调用成功" : "调用失败"}
            </span>
          </summary>
          <small>参数</small>
          <pre>{args}</pre>
          <small>结果</small>
          <pre>{result}</pre>
          {evidence && (
            <>
              <small>调用证据</small>
              <pre>{JSON.stringify(evidence, null, 2)}</pre>
            </>
          )}
        </details>
      ))}
    </section>
  );
}
export function ExpertDesk({
  space,
  role,
  refresh,
}: {
  space: string;
  role?: "review" | "arbitrate";
  refresh?: () => void;
}) {
  const [access, setAccess] = useState(""),
    [box, setBox] = useState<Inbox>(),
    [item, setItem] = useState<DeskItem>();
  const [labels, choose] = useState<(Verdict | "")[]>([]),
    [note, write] = useState("");
  const [busy, lock] = useState(false),
    [error, fail] = useState(""),
    [info, tell] = useState("");
  async function act(action: () => Promise<void>) {
    if (busy) return;
    lock(true);
    fail("");
    tell("");
    try {
      await action();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      lock(false);
    }
  }
  async function inbox() {
    const data = await request<Inbox>(space, "", { type: "expertInbox", key: access });
    setBox(data);
    setItem(undefined);
  }
  async function take(id: string) {
    const next = await request<DeskItem>(space, "", { type: "expertItem", key: access, id });
    setItem(next);
    choose(
      next.draft?.labels ||
        next.description.map((_, i) =>
          next.votes && unanimous(next.votes, i) ? next.votes[0].labels[i] : "",
        ),
    );
    write(next.draft?.note || "");
  }
  async function save(submit: boolean) {
    if (!item || !box) return;
    const { id, position, revision } = item;
    const saved = await request<{ revision: number }>(space, "", {
      type: "expertVote",
      key: access,
      id,
      position,
      revision,
      submit,
      labels,
      note,
    });
    if (!submit) {
      setItem({ ...item, revision: saved.revision });
      tell("草稿已保存");
      return;
    }
    setItem(undefined);
    refresh?.();
    tell(item.remaining > 1 ? "已提交，正在读取下一条" : "已完成本次分配");
    if (item.remaining > 1) {
      try {
        await take(id);
        tell("上一条已提交");
        return;
      } catch (e) {
        fail((e as Error).message);
      }
    }
    setBox({ ...box, tasks: box.tasks.filter((t) => t.id !== id) });
    await inbox();
  }
  const tasks = box?.tasks.filter((t) => !role || t.role === role);
  const reason = !!item?.votes || labels.some((v) => v === "unknown" || v === "fail");
  return (
    <div className="ex ex-stack">
      {box ? (
        <div className="between">
          <h2>
            {box.person} · {item ? item.name : role === "arbitrate" ? "争议仲裁" : "待办任务"}
          </h2>
          <div className="row">
            <button disabled={busy} onClick={() => act(inbox)}>
              {item ? (
                "返回待办"
              ) : (
                <>
                  <RefreshCw size={14} />
                  刷新
                </>
              )}
            </button>
            <button
              disabled={busy}
              onClick={() => {
                setBox(undefined);
                setItem(undefined);
                setAccess("");
                choose([]);
                write("");
                fail("");
                tell("");
              }}
            >
              <LogOut size={15} />
              退出评审
            </button>
          </div>
        </div>
      ) : (
        <form
          className="ex-login panel padded ex-stack"
          onSubmit={(e) => {
            e.preventDefault();
            void act(inbox);
          }}
        >
          <LockKeyhole size={24} />
          <h2>{role === "arbitrate" ? "进入争议仲裁" : "进入独立评审"}</h2>
          <p>
            {space === "demo" ? "示例项目" : "本地项目"} ·
            使用管理员分配的评审码。离开前请保存草稿，使用后请退出。
          </p>
          <input
            aria-label="评审码"
            autoComplete="off"
            type="password"
            required
            placeholder="输入个人评审码"
            value={access}
            onChange={(e) => setAccess(e.target.value.trim())}
          />
          <button disabled={busy || !access} className="primary">
            查看待办
            <ArrowRight size={15} />
          </button>
        </form>
      )}
      {!item &&
        tasks?.map((t) => (
          <section className="panel padded between" key={t.id}>
            <div>
              <h2>{t.name}</h2>
              <p>
                {t.role === "arbitrate" ? "仲裁" : "独立盲评"} · 剩余 {t.left} / {t.total} 条
              </p>
            </div>
            <button disabled={busy} className="primary" onClick={() => act(() => take(t.id))}>
              {t.role === "arbitrate" ? "开始仲裁" : "开始盲评"}
            </button>
          </section>
        ))}
      {!item && tasks?.length === 0 && (
        <div className="panel padded">
          暂无待办。{role === "arbitrate" ? "所有评审人提交后，有分歧的样本才会进入仲裁。" : ""}
        </div>
      )}
      {item && (
        <div className="ex-split">
          <Evidence item={item} />
          <section className="panel padded ex-stack">
            <h2>
              {item.votes ? "裁决争议" : "独立盲评"} · 第 {item.position + 1} /{" "}
              {item.position + item.remaining} 条
            </h2>
            {item.votes && (
              <>
                <p>仅裁决有分歧的维度，一致项已锁定。编号与下方维度一一对应。</p>
                <Votes votes={item.votes} />
              </>
            )}
            {item.description.map((d, i) => {
              const fixed = item.votes && unanimous(item.votes, i);
              return (
                <div key={i} className="ex-line ex-stack">
                  <b>
                    {i + 1}. {d.title}　
                    <small>
                      {d.required ? "必过" : "诊断"}
                      {fixed && " · 已一致"}
                    </small>
                  </b>
                  <div className="ex-note">{d.guide}</div>
                  <div className="ex-choice">
                    {verdicts.map((v) => (
                      <button
                        key={v}
                        aria-pressed={labels[i] === v}
                        className={v}
                        aria-label={"维度 " + (i + 1) + " " + verdictName[v]}
                        disabled={busy || fixed}
                        onClick={() => {
                          choose(labels.map((a, j) => (i === j ? v : a)));
                          tell("");
                        }}
                      >
                        {verdictName[v]}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
            <label>
              判定依据{reason ? "（必填）" : "（选填）"}
              <textarea
                aria-label="判定依据"
                maxLength={1000}
                value={note}
                disabled={busy}
                onChange={(e) => {
                  write(e.target.value);
                  tell("");
                }}
                placeholder="引用关键输出或工具调用，说明判断依据。请勿填写身份信息。"
              />
            </label>
            <small>提交后不可修改。未保存的内容会在离开后丢失。</small>
            <div className="row">
              <button disabled={busy} onClick={() => act(() => save(false))}>
                保存草稿
              </button>
              <button
                className="primary"
                disabled={busy || labels.includes("") || (reason && !note.trim())}
                onClick={() => act(() => save(true))}
              >
                {item.votes ? "提交仲裁" : "提交评审"}
              </button>
            </div>
          </section>
        </div>
      )}
      {info && (
        <div role="status" className="notice">
          {info}
        </div>
      )}
      {error && (
        <div role="alert" className="error">
          {error}{" "}
          {item && (
            <button disabled={busy} onClick={() => act(() => take(item.id))}>
              重新领取
            </button>
          )}
        </div>
      )}
    </div>
  );
}
