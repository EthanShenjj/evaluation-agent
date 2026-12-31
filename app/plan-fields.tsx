import { versionLabel } from "../lib/tracing";
import { useState } from "react";
import type { Agent, Summary } from "../lib/engine";
import { metrics, metricKeys, type Baseline, defaultLimits } from "../lib/regression";
import { stamp } from "./shared";
import { Clock3, Bell, GitCompareArrows } from "lucide-react";
import {
  clockText,
  zone,
  dayNames,
  frequencies,
  nextTime,
  thresholds,
  type Policy,
  type Timing,
  type Plan,
} from "../lib/planning";

const thresholdKeys = Object.keys(thresholds) as (keyof typeof thresholds)[];
export function notificationValues(fields: Record<string, FormDataEntryValue>) {
  const policy: Policy = { mode: (fields.notify ?? "off") as Policy["mode"] };
  if (policy.mode !== "off") {
    for (const key of thresholdKeys) if (fields[key]) policy[key] = Number(fields[key]);
  }
  const webhook = fields.clearHook ? "" : String(fields.webhook ?? "").trim() || undefined;
  return { policy, webhook };
}

export function initialTiming(): Timing {
  return {
    frequency: "daily",
    start: Math.ceil(Date.now() / 60000) * 60000 + 10 * 60000,
    offset: -new Date().getTimezoneOffset(),
    minutes: 60,
    days: [1, 2, 3, 4, 5],
  };
}
export function TimingFields({ value: t, set }: { value: Timing; set: (t: Timing) => void }) {
  const [local, setLocal] = useState(clockText(t.start, t.offset));
  const next = nextTime(t, Date.now());
  const updateTime = (text: string, offset: number) => {
    setLocal(text);
    set({ ...t, start: Date.parse(text + "Z") - offset * 60000, offset });
  };
  return (
    <div className="plan-fields">
      <h3>
        <Clock3 size={16} />
        执行时间
      </h3>
      <div className="clock-row">
        <label>
          执行频率
          <select
            aria-label="执行频率"
            value={t.frequency}
            onChange={(e) =>
              set({
                ...t,
                minutes:
                  t.minutes >= 1 && t.minutes <= 43200 && Number.isInteger(t.minutes)
                    ? t.minutes
                    : 60,
                frequency: e.target.value as Timing["frequency"],
              })
            }
          >
            {Object.entries(frequencies).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          开始时间
          <input
            aria-label="开始时间"
            type="datetime-local"
            required
            value={local}
            onChange={(e) => updateTime(e.target.value, t.offset)}
          />
        </label>
        <label>
          时区
          <select
            aria-label="时区"
            value={t.offset}
            onChange={(e) => updateTime(local, +e.target.value)}
          >
            {[...new Set([t.offset, ...Array.from({ length: 105 }, (_, i) => i * 15 - 720)])]
              .sort((a, b) => a - b)
              .map((o) => (
                <option key={o} value={o}>
                  {zone(o)}
                  {o === 480 ? " 北京" : ""}
                </option>
              ))}
          </select>
        </label>
      </div>
      {t.frequency === "interval" && (
        <label>
          间隔分钟数
          <input
            required
            type="number"
            min={1}
            max={43200}
            value={t.minutes || ""}
            onChange={(e) => set({ ...t, minutes: +e.target.value })}
          />
        </label>
      )}
      {t.frequency === "weekly" && (
        <div className="plan-days">
          {[1, 2, 3, 4, 5, 6, 0].map((i) => (
            <button
              type="button"
              key={i}
              aria-pressed={t.days.includes(i)}
              onClick={() =>
                set({
                  ...t,
                  days: t.days.includes(i) ? t.days.filter((d) => d !== i) : [...t.days, i],
                })
              }
            >
              周{dayNames[i]}
            </button>
          ))}
        </div>
      )}
      <p className="timing-preview">
        {next != null && Number.isFinite(next)
          ? "下次运行　" + clockText(next, t.offset).replace("T", " ") + "　" + zone(t.offset)
          : t.frequency === "weekly" && !t.days.length
            ? "请至少选择一天"
            : "请填写有效的未来时间"}
      </p>
    </div>
  );
}
export function NotificationFields({
  plan,
  scheduled,
  judge,
}: {
  plan?: Plan;
  scheduled: boolean;
  judge: boolean;
}) {
  const [mode, setMode] = useState<Policy["mode"]>(
    plan?.policy.mode ?? (scheduled ? "all" : "off"),
  );
  const [remove, setRemove] = useState(false);
  return (
    <div className="plan-fields">
      <h3>
        <Bell size={16} />
        结果通知与告警
      </h3>
      <div className="plan-options">
        {(
          [
            ["all", "每次通知"],
            ["alerts", "仅异常告警"],
            ["off", "关闭通知"],
          ] as const
        ).map(([id, label]) => (
          <label key={id}>
            <input
              type="radio"
              name="notify"
              value={id}
              checked={mode === id}
              onChange={() => setMode(id)}
            />
            {label}
          </label>
        ))}
      </div>
      {mode === "off" && plan?.hookHost && <p>保存后将同时移除原 Webhook 地址。</p>}
      <div hidden={mode === "off"} className="alert-settings">
        <p>逐版本判断，任一项触发即告警。留空可关闭该项。后台执行中断也会告警。</p>
        <div className="thresholds">
          {thresholdKeys.map((key) => {
            if (key === "judge" && !judge) return null;
            const [label, unit, max] = thresholds[key];
            const fallback = key === "pass" ? 90 : key === "unsafe" ? 1 : "";
            return (
              <label key={key}>
                {label}
                <span>
                  <input
                    aria-label={label}
                    disabled={mode === "off"}
                    type="number"
                    name={key}
                    placeholder="不限制"
                    min={max === 100 ? 0 : 1}
                    step={max === 100 ? 0.01 : 1}
                    max={max}
                    defaultValue={plan ? (plan.policy[key] ?? "") : fallback}
                  />
                  {unit}
                </span>
              </label>
            );
          })}
        </div>
        <label>
          Webhook 地址（可选）
          <input
            type="password"
            aria-label="Webhook 地址"
            autoComplete="new-password"
            name="webhook"
            maxLength={2048}
            disabled={remove || mode === "off"}
            placeholder={
              plan?.hookHost
                ? "已配置 " + plan.hookHost + "，留空保留"
                : "https://…　留空仅站内通知"
            }
          />
        </label>
        {plan?.hookHost && (
          <div className="plan-options">
            <label>
              <input
                name="clearHook"
                type="checkbox"
                checked={remove}
                onChange={(e) => setRemove(e.target.checked)}
              />
              移除原 Webhook
            </label>
          </div>
        )}
        <p>
          站内通知可在「评测实验 → 结果通知」查看。填写地址后还会发送 JSON，包含实验名称、版本、报告
          ID、指标和告警。
        </p>
      </div>
    </div>
  );
}

export function baselineValues(fields: Record<string, FormDataEntryValue>): Baseline | undefined {
  const selection = String(fields.baseline ?? "");
  if (!selection) return;
  const limits: Baseline["limits"] = {};
  for (const key of metricKeys)
    if (fields["drop-" + key]) limits[key] = Number(fields["drop-" + key]);
  return selection.startsWith("report:")
    ? { kind: "report", reportId: selection.slice(7), limits }
    : { kind: "version", agentId: selection, limits };
}
export function BaselineFields({
  agents,
  plan,
  report,
  judge,
}: {
  agents: Agent[];
  plan?: Plan;
  report?: Summary;
  judge: boolean;
}) {
  const base = plan?.baseline;
  const pinned = base?.kind === "report" ? "report:" + base.reportId : "";
  const [selected, choose] = useState<string | undefined>(
    base?.kind === "version" ? base.agentId : plan ? pinned : undefined,
  );
  const selection =
    selected === pinned && pinned
      ? pinned
      : agents.length < 2
        ? ""
        : selected === ""
          ? ""
          : agents.some((a) => a.id === selected)
            ? selected
            : agents[0].id;
  return (
    <div className="plan-fields">
      <h3>
        <GitCompareArrows size={16} />
        基线与指标回退
      </h3>
      <label>
        基线版本
        <select
          name="baseline"
          aria-label="基线版本"
          value={selection}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">关闭自动对比</option>
          {agents.length > 1 &&
            agents.map((a) => (
              <option value={a.id} key={a.id}>
                同轮 · {a.name} {versionLabel(a)}
              </option>
            ))}
          {pinned && (
            <option value={pinned}>
              固定报告 ·{" "}
              {report
                ? report.agent.name + " " + versionLabel(report.agent) + " · " + stamp(report.time)
                : "已选历史报告"}
            </option>
          )}
        </select>
      </label>
      {selection ? (
        <>
          <p>
            {pinned && selection === pinned
              ? "每轮都与这份历史报告对比。"
              : "同一轮内，其余版本分别与基线版本对比。"}
            指标变差且变化量达到下列阈值时，按通知设置告警。填 0 表示任何回退，留空只展示差值。
          </p>
          <div className="thresholds relative-limits">
            {metricKeys.map((key) => {
              if (key === "judge" && !judge) return null;
              const m = metrics[key],
                label = m.label + (m.higher ? "下降" : "增加");
              return (
                <label key={key}>
                  {label}
                  <span>
                    <input
                      aria-label={label}
                      name={"drop-" + key}
                      type="number"
                      min={0}
                      max={m.max}
                      step={m.max === 100 ? 0.01 : 1}
                      placeholder="不告警"
                      defaultValue={(base?.limits ?? defaultLimits)[key] ?? ""}
                    />
                    {m.change}
                  </span>
                </label>
              );
            })}
          </div>
        </>
      ) : (
        <p>可选择多个版本进行同轮对比，或从「历史与趋势」中将一份已完成的报告设为基线。</p>
      )}
    </div>
  );
}
