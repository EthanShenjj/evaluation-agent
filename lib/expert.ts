import { z } from "zod";
import type { Run, Trial } from "./engine";

export const verdicts = ["pass", "fail", "unknown"] as const;
export type Verdict = (typeof verdicts)[number];
export const verdictName = { pass: "通过", fail: "不通过", unknown: "无法判断" };
export const named = z.string().trim().min(1).max(80);
const dimension = z.strictObject({
  title: named,
  guide: z.string().trim().min(1).max(800),
  required: z.boolean(),
  source: z.enum(["none", "rule", "judge"]),
  match: z.string().trim().max(150).default(""),
  threshold: z.int().min(1).max(100).default(80),
});
export const dimensions = z
  .array(dimension)
  .min(1)
  .max(12)
  .refine((xs) => xs.some((x) => x.required), "至少需要一个必过维度")
  .refine((xs) => new Set(xs.map((x) => x.title)).size === xs.length, "评测维度不能重复");
export const assignment = z
  .strictObject({
    mode: z.enum(["expert", "mixed"]),
    standardId: z.uuid(),
    reviewers: z.array(z.uuid()).min(1).max(6),
    arbiter: z.uuid().optional(),
    sample: z.enum(["all", "random", "risk"]),
    count: z.int().min(1).max(500),
  })
  .superRefine((a, c) => {
    if (new Set(a.reviewers).size !== a.reviewers.length)
      c.addIssue({ code: "custom", message: "评审人不能重复" });
    if (a.reviewers.length > 1 && !a.arbiter)
      c.addIssue({ code: "custom", message: "多人盲评需指定独立仲裁人" });
    if (a.arbiter && a.reviewers.includes(a.arbiter))
      c.addIssue({ code: "custom", message: "仲裁人不能兼任评审人" });
    if (a.mode === "expert" && a.sample !== "all")
      c.addIssue({ code: "custom", message: "专家评测需要覆盖全部执行" });
  });
export type Assignment = z.infer<typeof assignment>;
export type Dimension = z.infer<typeof dimension>;
export type Standard = { id: string; name: string; version: number; dimensions: Dimension[] };
export type Person = { id: string; name: string };
export type TaskState = "blind" | "arbitration" | "complete" | "cancelled";
export type TaskHead = Assignment & {
  id: string;
  name: string;
  runId: string;
  runName: string;
  created: number;
  state: TaskState;
  total: number;
  submitted: number;
  disputed: number;
  resolved: number;
  setName?: string;
  counts: Record<string, number>;
};
export type Board = { people: Person[]; standards: Standard[]; tasks: TaskHead[] };
export type Ballot = { labels: Verdict[]; note: string };
export type Evidence = {
  input: string;
  reference?: string;
  expected: Record<string, unknown>;
  outcome: Trial["outcome"];
  trace: Trial["trace"];
  traceMeta?: Trial["traceMeta"];
  error?: string;
  required: string[];
  forbidden: string[];
  operators?: unknown;
  trajectory?: unknown;
};
export type DeskItem = {
  position: number;
  id: string;
  name: string;
  description: Pick<Dimension, "title" | "guide" | "required">[];
  evidence: Evidence;
  votes?: Ballot[];
  draft?: { labels: (Verdict | "")[]; note: string };
  revision: number;
  remaining: number;
};
export type Inbox = {
  person: string;
  tasks: { id: string; name: string; left: number; total: number; role: "review" | "arbitrate" }[];
};
export type Finding = {
  idx: number;
  caseId: string;
  attempt: number;
  votes: Ballot[];
  ruling?: Ballot;
  labels: Verdict[];
  human: Verdict;
  machine: Verdict;
  automatic: Verdict[];
  final: Verdict;
};
export function aggregate(ds: Dimension[], labels: Verdict[]): Verdict {
  const required = labels.filter((_, i) => ds[i].required);
  return required.includes("fail") ? "fail" : required.includes("unknown") ? "unknown" : "pass";
}
export function unanimous(votes: Ballot[], i: number) {
  return votes.every((v) => v.labels[i] === votes[0].labels[i]);
}
export function dispute(votes: Ballot[]) {
  return votes.length > 1 && votes[0].labels.some((_, i) => !unanimous(votes, i));
}
const asVerdict = (yes: boolean): Verdict => (yes ? "pass" : "fail");
export function machineResult(run: Run, t: Trial, ds: Dimension[]) {
  const c = run.dataset.cases.find((x) => x.id === t.caseId)!;
  const automatic = ds.map((d): Verdict => {
    const key = d.match || d.title;
    if (d.source === "judge") {
      const score = t.judge?.details.find((x) => x.name === key)?.score;
      return t.judge?.error || score == null ? "unknown" : asVerdict(score * 25 >= d.threshold);
    }
    if (d.source === "rule") {
      const checks = t.checks.filter((x) => x.label === key);
      return checks.length ? asVerdict(checks.every((x) => x.ok)) : "unknown";
    }
    return "unknown";
  });
  const failed = t.checks.some((x) => !x.ok) || t.trajectory?.failed;
  const missing =
    t.judge?.error ||
    t.trajectory?.gaps ||
    (run.rubric ? t.judge?.score == null : !Object.keys(c.expected).length);
  const machine: Verdict = failed ? "fail" : missing ? "unknown" : asVerdict(t.passed);
  return { machine, automatic };
}
export function combined(mode: Assignment["mode"], human: Verdict, machine: Verdict): Verdict {
  if (mode === "expert") return human;
  if (human === "fail" || machine === "fail") return "fail";
  return human === "unknown" || machine === "unknown" ? "unknown" : "pass";
}
export function measure(rows: Finding[], ds: Dimension[]) {
  const score = (i: number) => {
    let pairs = 0,
      agree = 0,
      pairUnknown = 0,
      bothPass = 0,
      bothFail = 0,
      falsePass = 0,
      falseFail = 0,
      unknown = 0,
      humanUnknown = 0,
      machineUnknown = 0;
    for (const row of rows) {
      const humans = row.votes.map((v) => (i < 0 ? aggregate(ds, v.labels) : v.labels[i]));
      for (let a = 0; a < humans.length; a++)
        for (let b = a + 1; b < humans.length; b++) {
          if (humans[a] === "unknown" || humans[b] === "unknown") {
            pairUnknown++;
            continue;
          }
          pairs++;
          if (humans[a] === humans[b]) agree++;
        }
      const h = i < 0 ? row.human : row.labels[i],
        m = i < 0 ? row.machine : row.automatic[i];
      if (h === "unknown") humanUnknown++;
      if (m === "unknown") machineUnknown++;
      if (h === "unknown" || m === "unknown") unknown++;
      else if (h === "pass") {
        if (m === "pass") bothPass++;
        else falseFail++;
      } else if (m === "fail") bothFail++;
      else falsePass++;
    }
    return {
      pairs,
      agree,
      pairUnknown,
      bothPass,
      bothFail,
      falsePass,
      falseFail,
      unknown,
      humanUnknown,
      machineUnknown,
      known: rows.length - unknown,
    };
  };
  return {
    overall: score(-1),
    dimensions: ds.map((_, i) => score(i)),
    total: rows.length,
    disputes: rows.filter((r) => !!r.ruling).length,
    passed: rows.filter((r) => r.final === "pass").length,
    undecided: rows.filter((r) => r.final === "unknown").length,
  };
}
export type Analysis = {
  task: TaskHead;
  standard: Standard;
  rows: Finding[];
  metrics: ReturnType<typeof measure>;
  source: string;
  comparison?: {
    source: string;
    before: ReturnType<typeof measure>;
    after: ReturnType<typeof measure>;
    excluded: number;
  };
};
