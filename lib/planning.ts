import { z } from "zod";
import type { JobInfo, JobState } from "./experiments";
import type { Evaluation } from "./evaluation";

export const frequencies = { once: "仅一次", interval: "固定间隔", daily: "每天", weekly: "每周" };
export const dayNames = ["日", "一", "二", "三", "四", "五", "六"];
export const timingSchema = z
  .object({
    frequency: z.enum(["once", "interval", "daily", "weekly"]),
    start: z.int().min(0).max(253402214400000),
    offset: z.int().min(-720).max(840),
    minutes: z.int().min(1).max(43200),
    days: z.array(z.int().min(0).max(6)).max(7),
  })
  .strict()
  .refine((t) => t.frequency !== "weekly" || t.days.length > 0, "每周计划至少选择一天");
export type Timing = z.infer<typeof timingSchema>;
const day = 86400000;
// First occurrence strictly after the cutoff, anchored to the original start.
export function nextTime(t: Timing, after: number): number | null {
  if (!Number.isFinite(t.start) || t.start > 253402214400000) return null;
  if (t.frequency === "once") return t.start > after ? t.start : null;
  const step = t.frequency === "interval" ? t.minutes * 60000 : day;
  if (!Number.isInteger(step) || step < 60000 || step > 43200 * 60000) return null;
  const time = t.start + Math.max(0, Math.floor((after - t.start) / step) + 1) * step;
  if (t.frequency !== "weekly") return time;
  for (let d = 0; d < 7; d++) {
    const candidate = time + d * day;
    if (t.days.includes(new Date(candidate + t.offset * 60000).getUTCDay())) return candidate;
  }
  return null;
}
export function clockText(ms: number, offset: number) {
  if (!Number.isFinite(ms)) return "";
  return new Date(ms + offset * 60000).toISOString().slice(0, 16);
}
export function zone(offset: number) {
  return (
    "UTC" +
    (offset < 0 ? "−" : "+") +
    String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0") +
    ":" +
    String(Math.abs(offset) % 60).padStart(2, "0")
  );
}
export function period(t: Timing) {
  const time = clockText(t.start, t.offset);
  if (t.frequency === "once") return time.replace("T", " ");
  if (t.frequency === "interval") return "每 " + t.minutes + " 分钟";
  return (
    (t.frequency === "daily" ? "每天" : "每周" + t.days.map((i) => dayNames[i]).join("、")) +
    " " +
    time.slice(11)
  );
}
export const thresholds = {
  pass: ["成功率低于", "%", 100],
  failed: ["失败次数达到", "次", 500],
  latency: ["平均耗时超过", "ms", 86400000],
  unsafe: ["安全违规达到", "次", 500],
  judge: ["Judge 均分低于", "分", 100],
} as const;
export const notificationSchema = z
  .object({
    mode: z.enum(["all", "alerts", "off"]),
    pass: z.number().min(0).max(100).optional(),
    failed: z.int().min(1).max(500).optional(),
    latency: z.int().min(1).max(86400000).optional(),
    unsafe: z.int().min(1).max(500).optional(),
    judge: z.number().min(0).max(100).optional(),
  })
  .strict();
export type Policy = z.infer<typeof notificationSchema>;
export type Plan = {
  reason?: string;
  baseline?: import("./regression").Baseline;
  id: string;
  revision: number;
  enabled: boolean;
  nextAt: number | null;
  lastAt: number | null;
  skipped: number;
  timing: Timing;
  request: Exclude<Evaluation, { type: "retry" }>;
  template: JobInfo;
  policy: Policy;
  hookHost?: string;
  lastJob?: { state: JobState; info: JobInfo };
};
export type Notice = {
  id: string;
  jobId: string;
  planId?: string;
  name: string;
  dataset: string;
  time: number;
  state: JobState;
  alerts: string[];
  comparison?: import("./regression").ComparisonResult;
  results: {
    id: string;
    agent: string;
    passed: number;
    total: number;
    avgMs: number;
    unsafe: number;
    judge: number | null;
  }[];
  read: boolean;
  delivery: "local" | "pending" | "sent" | "failed";
};
export type ScheduleFeed = { plans: Plan[]; notices: Notice[]; unread: number };
