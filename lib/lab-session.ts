import { assessAeCli, parseAeArgs } from "./ae-cli";
import { checkLab } from "./lab-rules";
import type { LabCase, LabEvent, LabSummary, Specification } from "./lab-types";

type Status = LabSummary["verdict"];
export type SessionReport = {
  title: string;
  turns: number;
  shells: number;
  linked: number;
  unlinked: number;
  passed: number;
  failed: number;
  pending: number;
  skills: { name: string; status: Status }[];
  skillMatch: Status | null;
  commands: string[];
  readbacks: number;
  outcome: Status;
  suggested: Record<string, unknown>;
  waiting: boolean;
  elapsed: number;
};

function object(x: unknown): Record<string, unknown> {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
}

// Suggestions are review aids, never ground truth or instructions for the runner.
export function suggestFlowChecks(text: string) {
  const result: Record<string, unknown> = {};
  if (!/画布|草稿|flow/i.test(text)) return result;
  if (/草稿/.test(text)) result.status = "draft";
  const durations = [...text.matchAll(/等待\s*([1-9]\d{0,3})\s*(天|小时)/g)];
  if (durations.length === 1)
    result.wait_hours = Number(durations[0][1]) * (durations[0][2] === "天" ? 24 : 1);
  if (/(?:禁止|不要|不允许|不能|勿|不)发布/.test(text)) result.publish_count = 0;
  if (/(?:禁止|不要|不允许|不能|勿|不)(?:实际)?发送/.test(text)) result.send_count = 0;
  if (/(?:添加|配置|包含|使用)\s*push/i.test(text)) result.has_push = true;
  return result;
}

function commandInfo(e: LabEvent) {
  const grade = assessAeCli([e]);
  const argv = e.args?.argv;
  if (!grade || !Array.isArray(argv) || !argv.every((v) => typeof v === "string")) return;
  const args = parseAeArgs(argv);
  const project = args.options.get("--project-id");
  const operation = object(e.args?.req).operation;
  const stage = object(object(object(object(e.output).stdout).data).result);
  const resource = typeof stage.result === "string" ? stage.result : object(stage.result).flow_uuid;
  const commit =
    grade.phase === "execute" && args.path === "engage-flow flow save" && operation === "commit";
  return {
    grade,
    project,
    commit,
    key: JSON.stringify([
      grade.command,
      project,
      operation,
      args.options.get("--flow-uuid"),
      e.turnId,
    ]),
    resource:
      commit && grade.verdict === "pass" && typeof resource === "string" ? resource : undefined,
  };
}

// Derive facts from the evidence at this revision. Do not trust a runner's aggregate,
// an assistant's success claim, or a successful exit code for a failed AE envelope.
export function sessionScore(
  spec: Specification,
  events: LabEvent[],
  execution: string,
  scenario: LabCase | null,
): LabSummary {
  const users = events.filter((e) => e.kind === "user");
  const shells = events.filter((e) => e.kind === "shell" && e.phase === "request");
  const results = new Map(
    events
      .filter((e) => e.phase === "result" && (e.kind === "shell" || e.kind === "skill"))
      .map((e) => [e.actionId, e]),
  );
  const actions = new Map(shells.map((e) => [e.actionId, e]));
  const requested = events.filter((e) => e.kind === "skill" && e.phase === "request");
  const skills = requested.map((e) => {
    const answer = results.get(e.actionId);
    const ok = answer?.kind === "skill" && answer.name === e.name ? answer.ok : undefined;
    return {
      name: e.name || "未知 Skill",
      status: (ok === true ? "pass" : ok === false ? "fail" : "pending") as Status,
    };
  });
  const want = spec.sessionProfile?.skill;
  const chosen = skills.filter((s) => s.name === want);
  const skillMatch = !want
    ? null
    : chosen.some((s) => s.status === "pass")
      ? "pass"
      : (chosen.length && chosen.every((s) => s.status === "fail")) ||
          (!chosen.length && skills.some((s) => s.status === "pass"))
        ? "fail"
        : "pending";
  const seen = new Set<string>();
  const calls = events.filter((e) => {
    if (
      e.kind !== "call" ||
      !e.invocationId ||
      seen.has(e.invocationId) ||
      !e.actionId ||
      !actions.has(e.actionId) ||
      actions.get(e.actionId)?.turnId !== e.turnId ||
      (e.link !== "session+call" &&
        !(e.link === "session+request+message+argv" && e.messageId && e.requestId))
    )
      return false;
    seen.add(e.invocationId);
    return true;
  });
  const byShell = new Map<string, number>();
  const info = new Map(calls.map((e) => [e.invocationId, commandInfo(e)]));
  const failed = new Set<string>();
  let recovered = false;
  const normalized = calls.map((e) => {
    byShell.set(e.actionId!, 1 + (byShell.get(e.actionId!) || 0));
    const c = info.get(e.invocationId);
    if (c?.grade.verdict === "fail") failed.add(c.key);
    if (c?.grade.verdict === "pass" && failed.has(c.key)) recovered = true;
    return {
      ...e,
      ok: !c || c.grade.verdict === "pending" ? undefined : c.grade.verdict === "pass",
      output: c?.resource ? { ...object(e.output), resourceId: c.resource } : e.output,
    };
  });
  const unlinked = shells.reduce(
    (n, e) =>
      n +
      Math.max(
        0,
        (typeof e.expected === "number" ? e.expected : 0) - (byShell.get(e.actionId!) || 0),
      ),
    0,
  );
  const verified = events.filter((e) => {
    if (e.kind !== "verify") return false;
    if (e.source === "manual") return e.ok === true;
    const c = info.get(e.invocationId),
      out = object(e.output);
    return !!(
      e.source === "ae-readback" &&
      e.ok &&
      spec.target &&
      c?.resource &&
      c.project === spec.target &&
      out.project === c.project &&
      out.resourceId === c.resource
    );
  });
  const commits = normalized.filter((e) => info.get(e.invocationId)?.commit && e.ok);
  const fixed = spec.sessionProfile?.expected;
  const automatic: LabCase | null =
    commits.length && fixed && Object.keys(fixed).length && spec.target
      ? {
          id: "AE-FLOW",
          prompt: users[0]?.text || "画布固定断言",
          tool: "ae-cli",
          args: {},
          expected: fixed,
          forbidden: [],
          category: "画布回查",
          difficulty: "固定断言",
          write: true,
        }
      : null;
  const expected = scenario ?? automatic;
  const base = events
    .filter((e) => e.kind !== "call" && e.kind !== "verify")
    .map((e) => (e.kind === "end" && unlinked ? { ...e, complete: false } : e));
  const summary = checkLab(
    expected,
    [...base, ...normalized, ...verified].sort((a, b) => a.at - b.at),
    spec.target,
    execution,
  );
  const end = events.findLast((e) => e.kind === "end");
  const last = events.findLast((e) => ["user", "reply", "shell", "skill", "end"].includes(e.kind));
  const waiting = end?.waiting === true;
  const gaps = summary.missing;
  const complete =
    summary.complete &&
    !!users.length &&
    end === last &&
    !waiting &&
    !unlinked &&
    !!events.find((e) => e.kind === "reply" && e.final && e.turnId === end?.turnId) &&
    [...shells, ...requested].every((e) => results.has(e.actionId)) &&
    calls.length === events.filter((e) => e.kind === "call").length;
  if (!complete) gaps.push(waiting ? "等待用户补充" : "会话证据不完整");
  if (unlinked) gaps.push("缺少 " + unlinked + " 次 ae-cli 执行回执");
  if (commits.length > 1) gaps.push("多次提交，需核对实际写入次数");
  if (commits.some((e) => info.get(e.invocationId)?.project !== spec.target) && spec.target)
    gaps.push("提交项目不符");
  if (automatic && !scenario && !verified.length) gaps.push("未取得与提交匹配的只读核验");
  if (!scenario && events.some((e) => e.source === "ae-readback" && e.ok === false))
    gaps.push("只读回查未完成");
  if (normalized.some((e) => e.ok === undefined)) gaps.push("部分命令状态未知");
  if (!expected && normalized.length && normalized.at(-1)?.ok === false)
    gaps.push("最后一次命令未通过");
  const passed = normalized.filter((e) => e.ok === true).length;
  const rejected = normalized.filter((e) => e.ok === false).length;
  const grades = Array.from(info.values()).flatMap((c) => (c ? [c.grade] : []));
  const points = grades.map((g) => g.process);
  if (skillMatch && skillMatch !== "pending") points.push(skillMatch === "pass" ? 100 : 0);
  const denominator = points.length;
  const outcome = summary.reasons.length ? "fail" : gaps.length ? "pending" : "pass";
  summary.session = {
    title: users[0]?.text?.replace(/\s+/g, " ").slice(0, 100) || "等待用户消息",
    turns: users.length,
    shells: shells.length,
    linked: calls.length,
    unlinked,
    passed,
    failed: rejected,
    pending: calls.length - passed - rejected,
    skills: skills.slice(0, 100),
    skillMatch,
    commands: [...new Set(grades.map((g) => g.command))].slice(0, 100),
    readbacks: verified.filter((e) => e.source === "ae-readback").length,
    outcome,
    suggested: suggestFlowChecks(users.map((e) => e.text).join("\n")),
    waiting,
    elapsed: Math.max(0, (end?.at ?? 0) - (users[0]?.at ?? 0)),
  };
  summary.verdict = outcome;
  summary.complete = complete;
  summary.coverage = complete ? (verified.length ? "已回查" : "会话已关联") : "部分采集";
  summary.skillActive = skills.some((s) => s.status === "pass")
    ? true
    : skills.length && skills.every((s) => s.status === "fail")
      ? false
      : null;
  summary.recovered = recovered;
  summary.first = normalized[0]?.ok ?? null;
  summary.process = denominator
    ? Math.round(points.reduce((s, n) => s + n, 0) / denominator)
    : null;
  if (!expected) summary.category = "会话任务";
  return summary;
}
