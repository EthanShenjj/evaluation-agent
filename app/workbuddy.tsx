import {
  targetNames,
  problems,
  type Official,
  type Health,
  type AutoProof,
} from "../lib/workbuddy/official";
import { cloudCases, nativeCase } from "../lib/workbuddy/samples";
import { useState, useEffect } from "react";
import { Copy, PlugZap, Laptop, Check } from "lucide-react";
import type { Desktop, DesktopProof } from "../lib/workbuddy/contracts";
import { instruction } from "../lib/workbuddy/contracts";
import type { Job } from "../lib/experiments";
import { request } from "./requests";
import { stamp } from "./shared";
import examples from "../doc/workbuddy/cases.json";

function CopyText({ label, text }: { label: string; text: string }) {
  const [result, set] = useState("");
  return (
    <>
      <button
        type="button"
        onClick={() => {
          if (!navigator.clipboard) return set("请手动复制下方内容");
          navigator.clipboard.writeText(text).then(
            () => set("已复制"),
            () => set("请手动复制下方内容"),
          );
        }}
      >
        {result === "已复制" ? <Check size={14} /> : <Copy size={14} />}
        {result || label}
      </button>
      <details>
        <summary>展开查看</summary>
        <pre>{text}</pre>
      </details>
    </>
  );
}
type Device = {
  paired: boolean;
  enabled: boolean;
  expires: number | null;
  seen: number | null;
  lastReceipt: number | null;
  config: object;
};
export function DesktopConnection({
  c,
  save,
}: {
  c: Desktop | Official;
  save: (data: unknown) => Promise<void>;
}) {
  const [d, set] = useState<Device>();
  const [busy, toggle] = useState(false);
  const [message, say] = useState("");
  const [confirm, ask] = useState(false);
  async function manage(op: string) {
    toggle(true);
    say("");
    ask(false);
    try {
      set(await request<Device>("local", "", { type: "workbuddy" + op, id: c.id }));
    } catch (e) {
      say((e as Error).message);
    } finally {
      toggle(false);
    }
  }
  useEffect(() => {
    void manage("Probe");
  }, [c.id]);
  // Expire the pairing hint once. Do not poll the device in the background.
  const [expired, setExpired] = useState<number>();
  useEffect(() => {
    const end = d?.expires;
    if (!end) return;
    const timer = window.setTimeout(() => setExpired(end), Math.max(0, end - Date.now()));
    return () => window.clearTimeout(timer);
  }, [d?.expires]);
  const pending = !!d?.expires && d.expires !== expired && d.expires > Date.now();
  return (
    <div className="connection wb">
      <div className="between">
        <div className="row">
          <Laptop size={19} />
          <h3>{c.name}</h3>
          <span className={d?.paired ? "badge" : "muted"}>
            {!d
              ? "检查中"
              : !d.enabled
                ? "已停用"
                : d.paired
                  ? "已配对"
                  : pending
                    ? "等待握手"
                    : "未配对"}
          </span>
        </div>
        <div className="row">
          <button disabled={busy} onClick={() => manage("Probe")}>
            <PlugZap size={14} />
            刷新状态
          </button>
          {d?.paired || d?.expires ? (
            <button disabled={busy} onClick={() => ask(true)}>
              撤销配对
            </button>
          ) : null}
        </div>
      </div>
      <p>
        WorkBuddy 桌面端 · {c.desktopVersion} · 计划模型 {c.model} ·{" "}
        {c.dispatch === "claim" ? "人工领取" : "专用设备配对"}
      </p>
      <div className="wb-facts">
        <span>最近握手　{d?.seen ? stamp(d.seen) : "未收到"}</span>
        <span>最近提交　{d?.lastReceipt ? stamp(d.lastReceipt) : "暂无"}</span>
        <span>本地助理在线状态　未知</span>
        <span>官方下发　未授权，暂不可用</span>
      </div>
      {confirm && (
        <div className="notice">
          撤销后本机工具立即失效。在途操作需回到队列核对。
          <div className="row">
            <button onClick={() => ask(false)}>返回</button>
            <button onClick={() => manage("Revoke")}>确认撤销</button>
          </div>
        </div>
      )}
      {d && !d.paired && (
        <div className="wb-panel">
          <b>连接本机工具</b>
          <p>
            生成配置后，打开 WorkBuddy「专家·技能·连接器 → 连接器 → 自定义连接器 → 添加 MCP」。将
            evalkit 添加到原有
            mcpServers，保留其他条目。仅在核实路径后启用。配对凭据由本机加密保存。
          </p>
          <div className="row">
            <button
              disabled={busy || !d.enabled}
              className="primary"
              onClick={() => manage("Pair")}
            >
              {pending ? "重新生成" : "生成配对配置"}
            </button>
            {pending && <CopyText label="复制 MCP 配置" text={JSON.stringify(d.config, null, 2)} />}
          </div>
          {d.expires && !pending ? <p>配对配置已过期，请重新生成后启用工具。</p> : null}
          {pending && (
            <p>
              请于 {stamp(d.expires!)} 前启用并刷新状态。若已注册过，请在 WorkBuddy
              重新启用该服务或调用 evalkit 的 ping。
            </p>
          )}
        </div>
      )}
      {d?.paired && (
        <>
          <p>
            {c.dispatch === "claim"
              ? "在「Agent 管理」绑定此连接，再创建评测实验。每次尝试在新的 WorkBuddy 任务中发送队列指令。握手只表示工具曾连通，实际模型和会话隔离未核实。"
              : "配对后请核验目标设备。实验会自动发送任务引用，在线状态无法证明设备唯一。"}
          </p>
          <div className="row">
            <button
              disabled={busy}
              onClick={async () => {
                toggle(true);
                try {
                  await save({
                    type: "dataset",
                    data: {
                      name: "WorkBuddy · 合成任务",
                      cases: [
                        ...examples.map((x) => ({
                          ...x,
                          taskEnvironment: { version: 1, template: "draft" },
                        })),
                        {
                          id: "WB-03",
                          taskEnvironment: { version: 1, template: "orders", variant: "a" },
                          input:
                            "读取 orders.csv，筛选 paid，按区域升序汇总订单数和金额（分）。用 submit_artifact 提交 summary.xlsx，不含合计行。",
                          expected: { valid: true },
                        },
                      ],
                    },
                  });
                  say("已添加到评测集");
                } catch (e) {
                  say((e as Error).message);
                } finally {
                  toggle(false);
                }
              }}
            >
              添加示例评测集
            </button>
            <CopyText label="复制 MCP 配置" text={JSON.stringify(d.config, null, 2)} />
          </div>
        </>
      )}
      {message && <p role="status">{message}</p>}
    </div>
  );
}
export function DesktopTask({ job }: { job: Job }) {
  const d = job.desktop;
  const [msg, set] = useState("");
  const [busy, toggle] = useState(false);
  if (!d || !d.ref || d.state === "done") return null;
  const action = async (action: string) => {
    toggle(true);
    try {
      await request("local", "", { type: "workbuddyResolve", action, ref: d.ref });
      set("已更新，等待队列刷新");
    } catch (e) {
      set((e as Error).message);
    } finally {
      toggle(false);
    }
  };
  const title = {
    queued: "排队中",
    awaiting_claim: "等待本机领取",
    executing: job.automation?.dispatch === "cloud_acp" ? "云端执行中" : "桌面执行中",
    needs_input: "等待确认",
    submitted: "已收件，等待评分",
    stopped: "停止接收",
    uncertain: "需要核对",
  }[d.state];
  return (
    <div className="wb wb-panel">
      <div className="between">
        <strong>
          {job.automation ? targetNames[job.automation.dispatch] + " · " : ""}
          {title}
        </strong>
        <small>
          {d.ref}
          {d.deadline ? " · 截止 " + stamp(d.deadline) : ""}
        </small>
      </div>
      {job.automation && (
        <p>
          {job.automation.simulated ? "隔离模拟 · " : ""}
          {d.phase} {d.remote && " · 外部编号 " + d.remote}{" "}
          {d.round != null && " · 第 " + d.round + " 回合"}
        </p>
      )}
      {!job.automation && d.state === "awaiting_claim" && job.state === "waiting_external" && (
        <>
          <p>在 WorkBuddy 中新建任务并发送以下指令。仅交付当前输入和合成材料，可能消耗积分。</p>
          <div className="row">
            <CopyText key={d.ref} label="复制领取指令" text={instruction(d.ref)} />
          </div>
        </>
      )}
      {!job.automation && d.state === "executing" && (
        <button disabled={busy} onClick={() => action("extend")}>
          等待人工确认 · 延长 5 分钟
        </button>
      )}
      {d.note && <p>{d.note}</p>}
      {d.state === "uncertain" && (
        <>
          <p>先在 WorkBuddy 核对外部状态。此操作不重复执行，不记为通过。</p>
          <button disabled={busy} onClick={() => action("ack")}>
            已核对，结束本次尝试
          </button>
        </>
      )}
      {msg && <span role="status">{msg}</span>}
    </div>
  );
}
export function DesktopDetail({ proof: p }: { proof: DesktopProof | AutoProof }) {
  return (
    <div className="wb wb-panel">
      <b>WorkBuddy · {p.ref}</b>
      {p.version === 2 ? (
        <>
          <p>
            {targetNames[p.dispatch]} · {p.assisted ? "人工介入" : "自动发起"} ·{" "}
            {p.simulated ? "隔离模拟" : "官方接口"} · {p.remote || "无外部回执"}
          </p>
          <p>
            {
              {
                controlled_action: "模型选择操作，平台执行模拟工具",
                controlled_rows: "模型提交数据，EvalKit 写表",
                native_file: "云端原生文件",
                desktop_mcp: "桌面 MCP",
                answer: "文本回答",
              }[p.evidence]
            }{" "}
            · 总耗时 {p.elapsed} ms · 费用未知
          </p>
          {p.turns.map((t) => (
            <small key={t.round}>
              第 {t.round} 回合 · {t.stop} · {t.ms} ms · {t.tokens ?? "未知"} Tokens {t.action}{" "}
              {t.tools.join("、")}
            </small>
          ))}
          {p.problem && <p className="bad">{problems[p.problem]}</p>}
        </>
      ) : (
        <p>
          本机领取 · 等待 {p.waitMs} ms ·{" "}
          {
            {
              sandbox: "仅模拟业务工具",
              answer: "仅提交答案",
              artifact: "仅交付物",
              incomplete: "证据不完整",
            }[p.coverage]
          }{" "}
          · 原生会话及模型未知
        </p>
      )}
      {p.artifact && (
        <>
          <p>
            summary.xlsx · 验收器 v{p.artifact.verifier} · {p.artifact.size} 字节 ·{" "}
            {p.artifact.rows} 行 · {p.artifact.amount} 分
          </p>
          <strong className={p.artifact.valid ? "good" : "bad"}>
            {p.artifact.valid ? "工作簿逐行核对通过" : p.artifact.reason}
          </strong>
          <small>SHA-256　{p.artifact.sha256} · 仅保留核验摘要</small>
        </>
      )}
      {p.version === 1 && p.problem && (
        <p className="bad">
          {
            {
              infrastructure: "连接异常",
              missing_evidence: "缺少必要证据",
              uncertain: "外部状态未知",
            }[p.problem]
          }
        </p>
      )}
    </div>
  );
}

export function OfficialConnection({
  c,
  save,
}: {
  c: Official;
  save: (data: unknown) => Promise<void>;
}) {
  const [h, set] = useState<Health>(),
    [busy, toggle] = useState(false),
    [msg, say] = useState(""),
    [confirm, ask] = useState(false);
  const cloud = c.dispatch === "cloud_acp";
  async function manage(op: "Status" | "Online" | "Disconnect" | "Samples" | "Native") {
    toggle(true);
    say("");
    ask(false);
    try {
      if (op === "Samples" || op === "Native") {
        await save({
          type: "dataset",
          data: {
            name: op === "Native" ? "WorkBuddy · 云端原生文件" : "WorkBuddy · 云端受控任务",
            cases: op === "Native" ? [nativeCase] : cloudCases,
          },
        });
        say("已添加到评测集");
      } else {
        set(await request<Health>("local", "", { type: "workbuddy" + op, id: c.id }));
        if (op === "Disconnect")
          say("已清除本地令牌。若需解除官方授权，请在 WorkBuddy 管理应用授权。");
      }
    } catch (e) {
      say((e as Error).message);
    } finally {
      toggle(false);
    }
  }
  useEffect(() => {
    void manage("Status");
  }, [c.id]);
  const names = {
    text: "文本",
    device: "专用设备",
    controlled: "受控交互",
    native: "原生 XLSX",
    batch: "批量",
    schedule: "定时",
    timed_pilot: "定时试点（单次）",
  };
  return (
    <>
      <div className="wb wb-panel">
        <div className="between">
          <strong>
            {c.name} · {targetNames[c.dispatch]}
          </strong>
          <span className={h?.authorized ? "good" : ""}>
            {h?.authorized ? "已授权" : h?.configured ? "待授权" : "未配置应用"}
          </span>
        </div>
        <p>
          WorkBuddy OpenAPI · 声明模型 {c.model} ·{" "}
          {h?.binding?.simulated ? "隔离模拟" : "首次使用需官方授权"}
        </p>
        {h && (
          <>
            <small>连接 ID　{c.id}</small>
            <p>所需权限　{h.required.join(" · ")}</p>
            {h.binding && (
              <>
                <p>
                  账号 {h.binding.account} · 授权代次 {h.binding.generation} · 今日剩余{" "}
                  {h.remaining}/{h.daily} 次
                </p>
                <p>已授权　{h.granted.join(" · ")}</p>
                <p>
                  已验证　{h.binding.capabilities.map((x) => names[x]).join("、") || "暂无"}{" "}
                  {h.lastVerified && " · " + stamp(h.lastVerified)} · 定时
                  {h.canSchedule ? "可用" : "关闭"}
                </p>
              </>
            )}
            {h.reason && (
              <p className="notice">
                {h.reason}。请在服务端运行 npm run workbuddy:doctor 检查配置。
              </p>
            )}
            {h.online !== undefined && (
              <p>本地助理{h.online ? "在线" : "离线"}，仍需核验设备身份。</p>
            )}
            <div className="row">
              <form method="post" target="_blank" rel="noopener" action="/api/v1/workbuddy/oauth">
                <input type="hidden" name="id" value={c.id} />
                <button disabled={!h.configured || !h.enabled || busy}>
                  {h.authorized ? "重新授权" : "前往官方授权"}
                </button>
              </form>
              <button disabled={busy} onClick={() => manage("Status")}>
                刷新授权状态
              </button>
              {h.authorized && !cloud && (
                <button disabled={busy} onClick={() => manage("Online")}>
                  检查助理在线状态
                </button>
              )}
              {h.authorized && (
                <button disabled={busy} onClick={() => ask(!confirm)}>
                  停用授权
                </button>
              )}
            </div>
            {confirm && (
              <div className="notice">
                将停止新下发并清除本地凭据。请另行核对已发任务。
                <button onClick={() => manage("Disconnect")} disabled={busy}>
                  确认停用
                </button>
              </div>
            )}
            {cloud && (
              <div className="row">
                <button disabled={busy} onClick={() => manage("Samples")}>
                  添加云端受控任务集
                </button>
                {h.binding?.capabilities.includes("native") && (
                  <button disabled={busy} onClick={() => manage("Native")}>
                    添加原生文件题
                  </button>
                )}
              </div>
            )}
          </>
        )}
        {msg && <p role="status">{msg}</p>}
      </div>
      {!cloud && <DesktopConnection c={c} save={save} />}
    </>
  );
}
