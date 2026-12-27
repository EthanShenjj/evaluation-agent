import { targetNames, type Consent } from "../lib/workbuddy/official";
import { useState } from "react";
import type { ReportIndex, Workspace } from "../lib/engine";
import { canRetry } from "../lib/experiments";
import { Modal } from "./shared";

export function Retry({
  run,
  work,
  close,
  submit,
}: {
  run: ReportIndex;
  work: Workspace;
  close: () => void;
  submit: (id: string, automation?: Consent) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const auto = run.workbuddy?.version === 2 ? run.workbuddy : undefined;
  const [agreed, agree] = useState(false);
  const [error, setError] = useState("");
  const count = run.trials.filter((t) => canRetry(run, t)).length;
  const calls = count * (Number(run.mode === "live") + Number(!!run.rubric));
  const host = (id?: string) => {
    const target = work.connections.find((c) => c.id === id);
    return target
      ? target.url
        ? new URL(target.url).host
        : auto
          ? targetNames[auto.dispatch]
          : "WorkBuddy 本机领取"
      : "连接不可用";
  };
  return (
    <Modal
      title="重试失败项"
      close={() => {
        if (!busy) close();
      }}
    >
      <div className="stack">
        <strong>
          {run.agent.name} · {run.agent.version}　{run.dataset.name} v{run.dataset.version ?? 1}
        </strong>
        <p>
          仅重试 {count} 次{run.mode === "import" ? "异常评审" : "失败执行"}，沿用其余{" "}
          {run.stats.total - count} 次结果。新报告将重新计算指标，保留原始报告及复核记录。
        </p>
        {calls > 0 && (
          <div className="notice live-notice">
            <strong>
              {auto
                ? "重新发起 " + count + " 个独立任务，可能消耗积分"
                : "最多 " + calls + " 次请求，可能产生费用"}
            </strong>
            {auto && (
              <label>
                <input type="checkbox" checked={agreed} onChange={(e) => agree(e.target.checked)} />
                同意再次发送本次题面、提示词、合成材料和工具返回至{targetNames[auto.dispatch]}
                {auto.dispatch === "cloud_acp" ? "，每任务最多 " + auto.maxTurns + " 回合" : ""}
              </label>
            )}
            {run.mode === "live" && (
              <p>
                Agent · {run.source?.model}（{host(run.source?.id)}
                ）将再次执行失败任务，请确认环境已隔离。
              </p>
            )}
            {run.rubric && (
              <p>
                Judge · {run.rubric.model}（{host(run.rubric.connectionId)}
                ）将接收输入、预期、结果和轨迹。
              </p>
            )}
          </div>
        )}
        <p>重试将加入后台队列，可在评测实验中查看进度。</p>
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
            className="primary"
            disabled={busy || (!!auto && !agreed)}
            onClick={async () => {
              setBusy(true);
              setError("");
              try {
                await submit(
                  run.id,
                  auto
                    ? {
                        dispatch: auto.dispatch,
                        external: true,
                        maxTasks: count,
                        maxTurns: auto.maxTurns,
                      }
                    : undefined,
                );
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "提交中…" : "确认重试"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
