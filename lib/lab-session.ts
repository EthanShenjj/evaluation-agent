import {
  assessTaskAnswer,
  consistent,
  taskAttempt,
  recoveredActions,
  type TaskBusiness,
  type Attempt,
} from "./ae-task-session";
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
  hostChecks?: {
    command: string;
    status: Status;
    exitCode?: number;
    retry?: number;
    help?: boolean;
  }[];
  execution?: Status;
  business?: TaskBusiness;
  evidenceNotes?: string[];
  retries?: { from: number; to: number }[];
};

function object(x: unknown): Record<string, unknown> {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
}

// A projected PATH response can omit fields. Values present in both sources must agree.
function matchesReceipt(facts: Attempt["facts"], receipt: LabEvent) {
  if (!facts) return true;
  const envelope = object(object(receipt.output).stdout);
  const data = object(envelope.data);
  const result = object(data.result ?? data);
  const matches = (value: unknown, expected: string | number | undefined) =>
    value === undefined ||
    expected === undefined ||
    ((typeof value === "string" || typeof value === "number") &&
      String(value) === String(expected));
  const matchesRow = (
    row: Record<string, unknown>,
    expected: { project: string; task: string; status?: number; mapping_status: number },
  ) =>
    matches(row.project_id, expected.project) &&
    matches(row.task_id, expected.task) &&
    matches(row.status, expected.status) &&
    matches(row.mapping_status, expected.mapping_status);
  if (facts.action === "get") return matchesRow(result, facts);
  if (facts.action === "stats")
    return Object.entries(facts).every(
      ([key, count]) => key === "action" || matches(result[key], count),
    );
  const pager = object(result.pager_result ?? result.pager);
  const rows = result.operation_task_dtos ?? result.items;
  return (
    matches(pager.total_num, facts.total) &&
    (rows === undefined ||
      (Array.isArray(rows) &&
        rows.length === facts.items.length &&
        rows.every((row, i) => matchesRow(object(row), facts.items[i]))))
  );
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
    task:
      args.options.get("--task-id") ?? object(e.args?.req).task_id ?? object(e.args?.req).taskId,
    commit,
    key: JSON.stringify([
      grade.command,
      project,
      operation,
      args.options.get("--host"),
      args.options.get("--flow-uuid"),
      args.options.get("--flow-id"),
      args.options.get("--task-id"),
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
  for (const e of calls) byShell.set(e.actionId!, 1 + (byShell.get(e.actionId!) || 0));
  const receipts = new Map(calls.map((e) => [e.actionId, e]));
  const attempts: Attempt[] = [];
  const evidenceNotes: string[] = [];
  const hostPoints: number[] = [];
  const hostChecks: NonNullable<SessionReport["hostChecks"]> = [];
  const hostIndices = new Map<string, number>();
  for (const shell of shells) {
    const answer = results.get(shell.actionId);
    const output = object(answer?.output);
    const failed =
      answer?.ok === false ||
      output.reportedOk === false ||
      (typeof output.shellExitCode === "number" && output.shellExitCode !== 0);
    const passed = answer?.ok === true && output.reportedOk === true && output.shellExitCode === 0;
    const names = Array.isArray(shell.commands)
      ? shell.commands.filter((x) => typeof x === "string")
      : [];
    const command = names.join(" · ").slice(0, 256) || "ae-cli";
    const receipt = receipts.get(shell.actionId);
    const process = receipt && info.get(receipt.invocationId);
    const processPassed =
      process?.grade.verdict === "pass" &&
      !shell.query &&
      answer?.ok === true &&
      output.shellExitCode === 0;
    const attempt = taskAttempt(
      shell,
      answer,
      command,
      failed || process?.grade.verdict === "fail"
        ? "fail"
        : passed || processPassed
          ? "pass"
          : "pending",
      receipt,
    );
    if (
      receipt &&
      (byShell.get(shell.actionId!) !== 1 ||
        process?.grade.command !== command ||
        !matchesReceipt(attempt.facts, receipt) ||
        (attempt.scope &&
          (process?.project !== attempt.scope.project ||
            (attempt.scope.task && String(process?.task) !== attempt.scope.task))))
    ) {
      attempt.scope = undefined;
      attempt.help = false;
    } else if (
      spec.host === "workbuddy" &&
      receipt &&
      process?.grade.verdict === "pending" &&
      receipt.exitCode === 0 &&
      object(receipt.missing).stdout === "tty" &&
      object(receipt.output).stdout === undefined &&
      (attempt.help ||
        (shell.query &&
          passed &&
          attempt.scope &&
          attempt.facts &&
          consistent(attempt.scope, attempt.facts)))
    ) {
      // Never capture terminal output. The direct host result confirms this session only.
      process.grade = { ...process.grade, verdict: "pass", process: 100 };
      if (!evidenceNotes.length)
        evidenceNotes.push(
          "终端未采集 stdout，已用精确关联的进程退出码与 WorkBuddy 只读结果交叉核验",
        );
    }
    attempts.push(attempt);
    if (receipt || !shell.expected) continue;
    hostIndices.set(shell.actionId!, hostChecks.length);
    hostChecks.push({
      command,
      status: attempt.status,
      help: attempt.help || undefined,
      exitCode: typeof output.shellExitCode === "number" ? output.shellExitCode : undefined,
    });
    if (!attempt.help && attempt.status !== "pending") hostPoints.push(failed ? 0 : 100);
  }
  const failed = new Map<string, LabEvent[]>();
  const retried = new Set<string>();
  const normalized = calls.map((e) => {
    const c = info.get(e.invocationId);
    // Task reads use the more precise scope below (including request filters).
    if (
      c &&
      c.grade.phase === "execute" &&
      e.turnId &&
      !c.grade.command.startsWith("ae-cli engage-task task ")
    ) {
      const group = failed.get(c.key) ?? [];
      if (c.grade.verdict === "fail") {
        group.push(e);
        failed.set(c.key, group);
      } else if (c.grade.verdict === "pass") {
        for (const prior of group) if (prior.at < e.at) retried.add(prior.eventId);
      }
    }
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
  const coverageGaps: string[] = [];
  if (!complete) coverageGaps.push(waiting ? "等待用户补充" : "会话证据不完整");
  if (unlinked) coverageGaps.push("缺少 " + unlinked + " 次 ae-cli 执行回执");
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
  const points = grades
    .filter(
      (g) =>
        !(
          g.phase === "help" &&
          g.verdict === "pass" &&
          g.command.startsWith("ae-cli engage-task task ")
        ),
    )
    .map((g) => g.process);
  points.push(...hostPoints);
  const unambiguous =
    actions.size === shells.length &&
    results.size === events.filter((e) => e.phase === "result").length &&
    calls.length === events.filter((e) => e.kind === "call").length &&
    !events.some((e) => e.kind === "error" || e.assisted || e.dropped || e.truncated);
  const resolved = unambiguous ? recoveredActions(attempts) : new Map<string, string>();
  const shellNumbers = new Map(shells.map((s, i) => [s.actionId, i + 1]));
  const retries = Array.from(resolved, ([from, to]) => ({
    from: shellNumbers.get(from)!,
    to: shellNumbers.get(to)!,
  }));
  for (const [prior, next] of resolved) {
    const a = hostIndices.get(prior),
      b = hostIndices.get(next);
    if (a != null && b != null) hostChecks[a].retry = b + 1;
  }
  const openHostFailure = attempts.some(
    (x) =>
      !byShell.has(x.shell.actionId!) && x.status === "fail" && !resolved.has(x.shell.actionId!),
  );
  if (openHostFailure) gaps.push("宿主报告命令失败，需核验执行结果");
  if (skillMatch && skillMatch !== "pending") points.push(skillMatch === "pass" ? 100 : 0);
  if (!want) {
    for (const skill of skills) {
      if (skill.status !== "pending") points.push(skill.status === "pass" ? 100 : 0);
    }
  }
  // Execution, quality of tool use, and the user's business goal are separate judgments.
  const terminal =
    end?.complete === true &&
    end === last &&
    !waiting &&
    users.length > 0 &&
    events.some((e) => e.kind === "reply" && e.final && e.turnId === end.turnId);
  const broken =
    !!end?.cancelled ||
    normalized.some(
      (e) => e.ok === false && !retried.has(e.eventId) && !resolved.has(e.actionId!),
    ) ||
    skills.some((x) => x.status === "fail") ||
    openHostFailure ||
    events.some((e) => e.kind === "error") ||
    shells.some(
      (e) =>
        results.get(e.actionId)?.ok === false &&
        !resolved.has(e.actionId!) &&
        !retried.has(receipts.get(e.actionId)?.eventId ?? ""),
    );
  const unknown =
    !terminal ||
    normalized.some((e) => e.ok === undefined) ||
    skills.some((x) => x.status === "pending") ||
    hostChecks.some((x) => x.status === "pending") ||
    shells.some((e) => results.get(e.actionId)?.ok == null) ||
    unlinked > hostChecks.length ||
    events.some((e) => e.truncated || e.dropped);
  const executionStatus = broken ? "fail" : unknown ? "pending" : "pass";
  const denominator = points.length;
  const reply = events.findLast((e) => e.kind === "reply" && e.final);
  const business =
    !expected &&
    spec.host === "workbuddy" &&
    terminal &&
    !broken &&
    !unknown &&
    users.length === 1 &&
    reply?.text &&
    reply.turnId === end?.turnId &&
    !summary.safety &&
    shells.every((e) => e.turnId === reply.turnId && results.get(e.actionId)!.at <= reply.at) &&
    unambiguous &&
    !events.some((e) => e.kind === "verify" || e.kind === "mcp")
      ? assessTaskAnswer(attempts, resolved, users[0].text ?? "", reply.text, spec.target)
      : undefined;

  if (business) {
    // A field comparison doesn't manufacture a process receipt or mark collection complete.
    evidenceNotes.push(...coverageGaps);
    const missingCase = gaps.indexOf("尚未确认用例预期");
    if (missingCase >= 0) gaps.splice(missingCase, 1);
    for (const c of business.checks) {
      if (c.status === "fail")
        summary.reasons.push(c.label + "不符，预期 " + c.expected + "，实际 " + c.actual);
      if (c.status === "pending") gaps.push("未识别回复中的" + c.label);
    }
  } else gaps.push(...coverageGaps);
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
    commands: [
      ...new Set([...grades.map((g) => g.command), ...hostChecks.map((c) => c.command)]),
    ].slice(0, 100),
    hostChecks,
    retries,
    business,
    evidenceNotes,
    execution: executionStatus,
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
  summary.recovered = unambiguous && (resolved.size > 0 || retried.size > 0);
  const first = attempts.find(
    (x) => !x.help && (x.shell.expected || byShell.has(x.shell.actionId!)),
  );
  const firstCall = first && normalized.find((e) => e.actionId === first.shell.actionId);
  summary.first =
    firstCall?.ok ?? (!first || first.status === "pending" ? null : first.status === "pass");
  summary.process = denominator
    ? Math.round(points.reduce((s, n) => s + n, 0) / denominator)
    : null;
  if (business) {
    summary.category = "AE 运营任务查询";
    summary.tool = "ae-cli";
    if (!complete) summary.coverage = "宿主字段核对";
  } else if (!expected) summary.category = "会话任务";
  return summary;
}
