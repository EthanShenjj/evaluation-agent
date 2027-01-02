"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, MessagesSquare, ChevronRight, Search } from "lucide-react";
import { assessAeCli } from "../lib/ae-cli";
import { labels, type LabEvent, type LabSummary, type Specification } from "../lib/lab-types";
import { Empty } from "./shared";

type Session = {
  session: string;
  title: string;
  host: string;
  latest: string;
  tasks: number;
  passed: number;
  failed: number;
  linked: number;
  unlinked: number;
  process: number | null;
};
type Task = {
  id: string;
  host: string;
  version: string;
  created: string;
  summary: LabSummary | null;
};
type Page = { items: (Task | Session)[]; more: boolean; traceId?: string };
const format = (date: string) => new Date(date).toLocaleString("zh-CN", { hour12: false });

export function SessionList({
  initialSession,
  space,
  open,
  setup,
  request,
}: {
  initialSession?: string;
  space: string;
  open: (id: string) => void;
  setup: () => void;
  request: (space: string, body: undefined, q: string) => Promise<Page>;
}) {
  const [sid, select] = useState(initialSession ?? "");
  const [query, search] = useState("");
  const [offset, move] = useState(0);
  const [data, set] = useState<Page>();
  const [error, fail] = useState("");
  useEffect(() => {
    let active = true;
    let n = 0;
    async function refresh() {
      const id = ++n;
      try {
        const page = await request(
          space,
          undefined,
          "&" +
            new URLSearchParams({
              view: "sessions",
              session: sid,
              q: query,
              offset: String(offset),
            }),
        );
        if (active && n === id) {
          set(page);
          fail("");
        }
      } catch (e) {
        if (active) fail(e instanceof Error ? e.message : "读取会话失败");
      }
    }
    set(undefined);
    void refresh();
    const id = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 5000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [space, request, sid, query, offset]);
  const show = (key: string) => {
    move(0);
    select(key);
  };
  return (
    <section className="panel session-list">
      <div className="panel-head">
        <div className="row">
          {sid ? (
            <button onClick={() => show("")}>
              <ArrowLeft size={15} />
              全部会话
            </button>
          ) : (
            <MessagesSquare size={19} />
          )}
          <h2>{sid ? "会话 " + sid.slice(0, 10) : "会话评测"}</h2>
          {sid && data?.traceId && (
            <a className="link violet" href={`?space=${space}&trace=${data.traceId}`}>
              查看会话 Trace
            </a>
          )}
        </div>
        {!sid && (
          <div className="row">
            <Search size={15} />
            <input
              value={query}
              type="search"
              aria-label="搜索会话"
              placeholder="用户任务、Skill 或命令"
              onChange={(e) => {
                move(0);
                search(e.target.value);
              }}
            />
            <button onClick={setup}>采集设置</button>
          </div>
        )}
      </div>
      {error && (
        <div role="alert" className="error">
          {error}
        </div>
      )}
      {!data ? (
        <p className="padded">正在载入会话…</p>
      ) : !data.items.length ? (
        <Empty
          text={
            query
              ? "没有匹配的会话"
              : "暂无会话。请在采集设置中授权监听，启动后台服务或导入历史会话。"
          }
        />
      ) : (
        <>
          {data.items.map((row) => {
            if ("tasks" in row)
              return (
                <button
                  type="button"
                  className="session-row"
                  key={row.session}
                  onClick={() => show(row.session)}
                >
                  <span>
                    <b>{row.title || "会话采集中"}</b>
                    <small>
                      {row.host} · {row.session.slice(0, 10)} · {format(row.latest)}
                    </small>
                  </span>
                  <span>
                    {row.tasks} 项任务
                    <small>
                      通过 {row.passed} · 失败 {row.failed} · 待定{" "}
                      {row.tasks - row.passed - row.failed}
                    </small>
                  </span>
                  <span>
                    已关联 {row.linked} 次
                    <small>
                      {row.unlinked
                        ? "缺少 " + row.unlinked + " 次执行回执"
                        : "平均过程分 " + (row.process ?? "—")}
                    </small>
                  </span>
                  <ChevronRight size={16} />
                </button>
              );
            const g = row.summary;
            const s = g?.session;
            return (
              <button
                className="session-row"
                type="button"
                key={row.id}
                onClick={() => open(row.id)}
              >
                <span>
                  <b>{s?.title || "任务采集中"}</b>
                  <small>
                    {format(row.created)} · {row.host} {row.version}
                  </small>
                </span>
                <span>
                  {s?.turns ?? "—"} 轮对话 · {s?.shells ?? 0} 次终端调用
                  <small>{s?.skills.map((x) => x.name).join("、") || "未观察到 Skill"}</small>
                </span>
                <span>
                  <b className={"lab-status " + (g?.verdict || "")}>
                    {g ? labels[g.verdict] : "采集中"}
                  </b>
                  <small>
                    过程分 {g?.process ?? "—"} {g?.recovered ? " · 自主纠错" : ""}
                  </small>
                </span>
                <ChevronRight size={16} />
              </button>
            );
          })}
          <div className="panel-head">
            <small>
              第 {offset / 30 + 1} 页 · {sid ? "按任务开始时间排列" : "按最新任务排列"}
            </small>
            <div className="row">
              <button disabled={!offset} onClick={() => move(offset - 30)}>
                上一页
              </button>
              <button disabled={!data.more} onClick={() => move(offset + 30)}>
                下一页
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

export function SessionDetail({
  events,
  spec,
  g,
}: {
  events: LabEvent[];
  spec: Specification;
  g?: LabSummary;
}) {
  const s = g?.session;
  const calls = events.filter((e) => e.kind === "call");
  const checks = events.filter((e) => e.kind === "verify");
  const expected = spec.sessionProfile?.expected;
  return (
    <section className="session-detail stack">
      <div className="between">
        <div className="row">
          <h3>会话任务报告</h3>
          {g && (
            <>
              <span className={"lab-status " + g.verdict}>结果{labels[g.verdict]}</span>
              {s?.execution && (
                <span className={"lab-status " + s.execution}>执行检查{labels[s.execution]}</span>
              )}
              <b>过程分 {g.process ?? "—"}</b>
              {g.recovered && <small>已自主纠错</small>}
            </>
          )}
        </div>
        <small>
          会话 {spec.session?.slice(0, 10)} · {s?.turns ?? "—"} 轮 ·{" "}
          {s?.elapsed ? (s.elapsed / 1000).toFixed(1) + " 秒" : "尚无完整耗时"}
        </small>
      </div>
      {s && (
        <div className="lab-grid">
          <span>
            精确关联 <b>{s.linked}</b> 次<small>仅统计标识匹配的回执</small>
          </span>
          <span>
            会话内命令通过 <b>{s.passed}</b> / {s.linked}
            <small>
              失败 {s.failed} · 待核验 {s.pending}
            </small>
          </span>
          <span>
            只读回查 <b>{s.readbacks}</b> 次
            <small>
              终端调用 {s.shells} · 缺回执 {s.unlinked}
            </small>
          </span>
        </div>
      )}
      {s?.business && (
        <div className="lab-event stack">
          <h3>业务结果自动核对 · AE 项目 {s.business.project}</h3>
          <small>根据本次只读查询的结构化结果核对最终回复。仅核对下列字段，未重新执行命令。</small>
          {s.business.checks.map((check, i) => (
            <div className="row" key={i}>
              <b>{check.label}</b>
              <span>预期 {check.expected}</span>
              <span>实际 {check.actual}</span>
              <span className={"lab-status " + check.status}>{labels[check.status]}</span>
            </div>
          ))}
        </div>
      )}
      {!!s?.evidenceNotes?.length && <small>采集说明 · {s.evidenceNotes.join(" · ")}</small>}
      {events
        .filter((e) => e.kind === "user" || e.kind === "reply")
        .map((e) => (
          <div className={"turn " + e.kind} key={e.eventId}>
            <small>
              {e.kind === "user" ? (e.continuation ? "用户补充" : "用户需求") : "Agent 回复"}
            </small>
            <div>{e.text}</div>
          </div>
        ))}
      <div className="stack">
        <h3>Skill 调用与选择</h3>
        {s?.skillMatch && (
          <div>
            预期 {spec.sessionProfile?.skill} · {labels[s.skillMatch]}
          </div>
        )}
        {s?.skills.length ? (
          s.skills.map((skill, i) => (
            <div className="row" key={i}>
              <b>{skill.name}</b>
              <span className={"lab-status " + skill.status}>
                {skill.status === "pending"
                  ? "已请求，状态未知"
                  : skill.status === "pass"
                    ? "调用成功"
                    : "调用失败"}
              </span>
            </div>
          ))
        ) : (
          <small>没有可确认的 Skill 请求</small>
        )}
      </div>
      <div>
        <h3>CLI 执行明细</h3>
        {s?.retries?.map(({ from, to }) => (
          <div key={from}>
            第 {from} 次终端调用失败，第 {to} 次查询同一目标时已纠正。
          </div>
        ))}
        {!!s?.hostChecks?.length && (
          <div className="lab-event stack">
            <b>WorkBuddy 终端记录</b>
            <small>
              终端记录与 PATH 进程回执分开统计。失败尝试保留扣分，成功查看帮助不参与过程计分。
            </small>
            {s.hostChecks.map((c, i) => (
              <div key={i}>
                第 {i + 1} 次 · {c.command} · 退出码 {c.exitCode ?? "未知"} · {labels[c.status]}
                {c.retry && !s.retries && <b> · 第 {c.retry} 次调用已纠正</b>}
                {c.help && " · 查看帮助"}
              </div>
            ))}
          </div>
        )}
        {calls.length === 0 && (
          <small>{s?.unlinked === 0 ? "未检测到 CLI 调用" : "未取得可精确关联的 CLI 回执"}</small>
        )}
        {calls.length > 0 && (
          <small>
            下方逐条显示进程回执的独立判定。终端未采集输出时，回执可能待核验，会话评分可结合匹配的只读结果。
          </small>
        )}
        {calls.map((e) => {
          const grade = assessAeCli([e]);
          return (
            <details className="lab-event" key={e.eventId}>
              <summary>
                <b>{grade?.command || e.name}</b>　{grade ? labels[grade.verdict] : "待核验"} ·{" "}
                {e.durationMs} ms
              </summary>
              <small>
                {e.link === "session+call" ? "会话号与工具号" : "会话号、请求号、消息号与参数"} ·
                工具调用 {e.actionId?.slice(0, 10)} · 进程 {e.invocationId?.slice(0, 10)} · 退出码{" "}
                {e.exitCode}
              </small>
              {grade?.checks.map((c) => (
                <div key={c.label}>
                  {labels[c.result]} · {c.label} · {c.detail}
                </div>
              ))}
            </details>
          );
        })}
      </div>
      <div>
        <h3>业务核验</h3>
        {s?.suggested && Object.keys(s.suggested).length > 0 && (
          <small>从需求提取的候选值 {JSON.stringify(s.suggested)} · 需在下方确认后评分</small>
        )}
        {expected && Object.keys(expected).length > 0 && (
          <small>
            项目 {spec.target} · 固定画布断言 {JSON.stringify(expected)}
          </small>
        )}
        {!checks.length && <small>暂无核验回执。可在下方补充任务预期或人工核验。</small>}
        {checks.map((e) => (
          <div key={e.eventId} className="lab-event">
            <b>{e.source === "manual" ? "人工核验" : "AE 只读回查"}</b>
            <pre>{e.ok ? JSON.stringify(e.output, null, 2) : e.text}</pre>
          </div>
        ))}
      </div>
    </section>
  );
}
