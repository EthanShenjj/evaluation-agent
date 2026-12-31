import { z } from "zod";

export const defaults = {
  enabled: true,
  inbox: false,
  success: 30,
  failure: 180,
  scores: 365,
  media: 30,
  logs: 7,
};
const days = z.number().int().min(1).max(3650);
export const policySchema = z
  .object({
    enabled: z.boolean(),
    inbox: z.boolean().default(false),
    success: days,
    failure: days,
    scores: days,
    media: days,
    logs: days,
  })
  .strict();
export type Policy = typeof defaults;
export const categories = [
  ["success", "成功 Trace"],
  ["failure", "失败 Trace"],
  ["scores", "单条评分"],
  ["media", "截图与录屏"],
  ["logs", "调试日志"],
] as const;
export const TRACE = 1,
  SCORE = 2,
  MEDIA = 4,
  LOG = 8;
export const dayMs = 86400000;
export type Counts = { traces: number; scores: number; media: number; logs: number };
export type History = Counts & {
  time: number; manual: boolean; failed: number; runs: number; inbox?: number; lab?: number;
};
type SourceUsage = {
  total: number; archived: number; due: number; database: number; cold: number;
};
export type Usage = {
  policy: Policy;
  database: number;
  hot: number;
  cold: number;
  diskFree: number;
  diskTotal: number;
  total: number;
  archived: number;
  protected: number;
  due: Counts;
  inbox: SourceUsage;
  lab: SourceUsage & { hot: number };
  top: { id: string; name: string; time: number; hot: number; cold: number }[];
  history: History[];
  pending: number;
};
