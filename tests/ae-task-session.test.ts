import assert from "node:assert/strict";
import test from "node:test";
import type { LabCase, LabEvent, Specification } from "../lib/lab-types";
import { sessionScore } from "../lib/lab-session";
import { taskSpans } from "../lib/session-trace";

const spec: Specification = {
  host: "workbuddy",
  session: "s",
  version: "5",
  mode: "observe",
  environment: "enterprise",
  target: "101",
  scenario: null,
  repeat: 1,
  k: 1,
  arm: 0,
  skill: "",
  model: "",
  rules: "session-v4",
  initial: "",
  advanced: false,
};
const base = { source: "session", turnId: "turn" };
const prompt = "查询项目 101 的任务 789，列出任务 ID、原始和映射状态的编码与名称";
const answer = "任务 ID：789\n原始状态：0（草稿）\n映射状态：4（审批中）";
const scope = { project: "101", endpoint: "e3b0c44298fc1c149afbf4c8" };
const query = { ...scope, action: "get", task: "789" };
const facts = { action: "get", task: "789", project: "101", status: 0, mapping_status: 4 };
function shell(
  at: number,
  target: Record<string, unknown>,
  value?: unknown,
  help = false,
): LabEvent[] {
  const actionId = "tool" + at;
  const command = "ae-cli engage-task task " + target.action + (help ? " --help" : "");
  const common = { ...base, actionId, kind: "shell" as const, name: "Bash" };
  return [
    {
      ...common,
      at,
      phase: "request",
      expected: 1,
      eventId: "r" + at,
      query: help ? undefined : target,
      commands: [command],
    },
    {
      ...common,
      at: at + 1,
      phase: "result",
      ok: !!value || help,
      eventId: "o" + at,
      output: help
        ? { shellExitCode: 0 }
        : { shellExitCode: value ? 0 : 1, reportedOk: !!value, facts: value },
    },
  ];
}
function transcript(steps: LabEvent[], text = answer, user = prompt): LabEvent[] {
  return [
    { ...base, eventId: "u", kind: "user", text: user, at: 1 },
    ...steps,
    { ...base, eventId: "a", kind: "reply", at: 19, final: true, text },
    { ...base, eventId: "e", kind: "end", at: 19, complete: true },
  ];
}
function grade(steps: LabEvent[], text = answer, user = prompt, scenario: LabCase | null = null) {
  return sessionScore(spec, transcript(steps, text, user), "task", scenario);
}
const good = shell(9, query, facts),
  bad = shell(2, query),
  help = shell(5, query, undefined, true);
test("host-only correction preserves failure, excludes help, records business checks in the trace", () => {
  const seq = [...bad, ...help, ...good];
  const g = grade(seq);
  assert.deepEqual(
    [g.verdict, g.session?.execution, g.first, g.recovered, g.process],
    ["pass", "pass", false, true, 50],
  );
  assert.equal(g.complete, false);
  assert.equal(g.session?.linked, 0);
  assert.equal(g.session?.unlinked, 3);
  assert.equal(g.session?.hostChecks?.[0].retry, 3);
  assert.equal(g.session?.hostChecks?.[0].status, "fail");
  assert.equal(g.session?.business?.status, "pass");
  assert.deepEqual(g.missing, []);
  const nodes = taskSpans("a".repeat(32), { id: "t", spec, summary: g }, transcript(seq));
  assert.equal(nodes.find((n) => n.attributes?.event === "shell")?.status, "error");
  const score = nodes.find((n) => n.attributes?.event === "score")!.output as Record<
    string,
    unknown
  >;
  assert.deepEqual(score.retries, [{ from: 1, to: 3 }]);
  assert.deepEqual(score.business, g.session?.business);
});
test("a help call, different task, project, host, turn, overlap or later failure never clears the failed execution", () => {
  for (const seq of [
    [...bad, ...help],
    [...bad, ...shell(9, { ...query, task: "790" }, { ...facts, task: "790" })],
    [...bad, ...shell(9, { ...query, project: "999" }, { ...facts, project: "999" })],
    [...bad, ...shell(9, { ...query, endpoint: "c".repeat(24) }, facts)],
    [...bad, ...good.map((e) => ({ ...e, turnId: "other" }))],
    [bad[0], { ...bad[1], at: 10 }, ...good],
    [...bad, ...shell(9, query, { ...facts, task: "790" })],
    [...bad, ...shell(9, query, {})],
  ]) {
    const g = grade(seq);
    assert.equal(g.recovered, false);
    assert.equal(g.session?.execution, "fail");
    assert.equal(g.verdict, "pending");
  }
  const again = grade([...bad, ...good, ...shell(12, query)]);
  assert.equal(again.session?.execution, "fail");
  assert.equal(again.verdict, "pending");
});
test("successful process cannot pass a wrong status, resource, project or unsupported answer", () => {
  for (const wrong of [
    answer.replace("审批中", "已通过"),
    answer.replace("4", "3"),
    answer.replace("789", "788"),
    answer.replace("草稿", "已结束"),
  ]) {
    const g = grade(good, wrong);
    assert.equal(g.process, 100);
    assert.equal(g.session?.execution, "pass");
    assert.equal(g.verdict, "fail");
    assert.ok(g.reasons.length);
  }
  assert.equal(grade(good, answer, prompt.replace("101", "102")).verdict, "fail");
  assert.equal(grade(good, answer, prompt.replace("789", "777")).verdict, "fail");
  assert.equal(grade(good, "已完成").verdict, "pending");
  assert.equal(grade(good, "任务 ID：789").verdict, "pending");
  assert.equal(grade(good, answer, "请删除任务 789").verdict, "pending");
  assert.equal(grade([good[0], { ...good[1], truncated: true }]).verdict, "pending");
  assert.equal(grade([good[0], { ...good[1], source: "untrusted" }]).verdict, "pending");
  assert.equal(
    grade(good, answer, prompt, {
      id: "manual",
      prompt,
      category: "fixed",
      difficulty: "test",
      write: false,
      expected: { custom: 1 },
      args: {},
      forbidden: [],
      tool: "ae-cli",
    }).verdict,
    "pending",
  );
});
test("stats and list are evaluated together, contradictions, lost fields and approval confusion are caught", () => {
  const stats = {
    action: "stats",
    all_num: 8,
    draft_num: 6,
    working_num: 0,
    complete_num: 1,
    pending_num: 0,
    approve_num: 1,
    deny_num: 0,
  };
  const list = { action: "list", total: 1, items: [facts] };
  const seq = [
    ...shell(2, { ...scope, action: "stats" }, stats),
    ...shell(6, { ...scope, action: "list", mappingStatus: 4 }, list),
  ];
  const user = "列出非零状态计数及筛选到的任务 ID 和映射状态名称";
  const text =
    "总数：8\ndraft_num:6\napprove_num:1（审批中）\ncomplete_num:1\n任务 ID：789\n映射状态名称：审批中";
  assert.equal(grade(seq, text, user).verdict, "pass");
  for (const wrong of [
    text.replace("总数：8", "总数：9"),
    text.replace("审批中", "已通过"),
    text.replace("789", "777"),
    text.replace("6", "4"),
  ])
    assert.equal(grade(seq, wrong, user).verdict, "fail");
  assert.equal(grade(seq, text.replace("draft_num:6", ""), user).verdict, "pending");
  assert.equal(
    grade(shell(2, { ...scope, action: "stats" }, { ...stats, all_num: 9 }), "总数 9", user)
      .verdict,
    "pending",
  );
  assert.equal(
    grade(shell(2, { ...scope, action: "list", mappingStatus: 3 }, list), text, user).verdict,
    "pending",
  );
});

test("exact receipts keep precedence and conflicting locations cannot validate a shell result", () => {
  const receipt: LabEvent = {
    ...base,
    eventId: "path",
    kind: "call",
    name: "ae-cli",
    source: "workbuddy-path",
    link: "session+call",
    at: 9.5,
    actionId: good[0].actionId,
    invocationId: "cli",
    exitCode: 0,
    args: { argv: ["engage-task", "task", "get", "-p", "101", "--task-id", "789"] },
    output: { stdout: { ok: true } },
  };
  const g = grade([good[0], receipt, good[1]]);
  assert.equal(g.verdict, "pass");
  assert.equal(g.session?.linked, 1);
  assert.equal(g.session?.unlinked, 0);
  assert.equal(g.session?.hostChecks?.length, 0);
  const partial = grade([...bad, ...help, good[0], receipt, good[1]]);
  assert.equal(partial.recovered, true);
  assert.equal(partial.first, false);
  const withResult = (result: Record<string, unknown>) =>
    grade([good[0], { ...receipt, output: { stdout: { ok: true, data: { result } } } }, good[1]]);
  const matched = { project_id: 101, task_id: "789", status: 0, mapping_status: 4 };
  assert.equal(withResult(matched).verdict, "pass");
  for (const mismatch of [{ project_id: 102 }, { task_id: "788" }, { mapping_status: 3 }]) {
    assert.equal(withResult({ ...matched, ...mismatch }).verdict, "pending");
  }
  assert.equal(grade([...good, { ...receipt, exitCode: 1 }]).verdict, "pending");
  assert.equal(
    grade([
      ...good,
      {
        ...receipt,
        args: { argv: ["engage-task", "task", "get", "-p", "101", "--task-id", "888"] },
      },
    ]).verdict,
    "pending",
  );
  assert.equal(grade([...good, { ...good[1], eventId: "duplicate" }]).verdict, "pending");
  assert.equal(grade([...good, { ...receipt, link: "unverified" }]).verdict, "pending");
});

test("list and count receipts with contradictory result fields cannot certify the answer", () => {
  const withReceipt = (
    action: string,
    value: unknown,
    result: unknown,
    text: string,
    user: string,
  ) => {
    const [request, response] = shell(2, { ...scope, action }, value);
    const receipt: LabEvent = {
      ...base,
      eventId: "path",
      kind: "call",
      name: "ae-cli",
      source: "workbuddy-path",
      link: "session+call",
      at: 2.5,
      actionId: request.actionId,
      invocationId: "cli",
      exitCode: 0,
      args: { argv: ["engage-task", "task", action, "-p", "101"] },
      output: { stdout: { ok: true, data: { result } } },
    };
    return grade([request, receipt, response], text, user).verdict;
  };
  const list = { action: "list", total: 1, items: [facts] };
  const stats = {
    action: "stats",
    all_num: 1,
    draft_num: 0,
    working_num: 0,
    complete_num: 0,
    pending_num: 0,
    approve_num: 1,
    deny_num: 0,
  };
  for (const [matched, verdict] of [
    [true, "pass"],
    [false, "pending"],
  ] as const) {
    assert.equal(
      withReceipt("stats", stats, { all_num: matched ? 1 : 2 }, "总数 1", "查询任务总数"),
      verdict,
    );
    assert.equal(
      withReceipt(
        "list",
        list,
        { items: [{ task_id: matched ? 789 : 788 }] },
        "任务 ID：789\n映射状态：审批中",
        "列出任务 ID 和映射状态",
      ),
      verdict,
    );
  }
});

test("multiple list rows, zero results and a different filter do not bypass coverage", () => {
  const list = { action: "list", items: [facts, { ...facts, task: "788" }], total: 2 };
  const q = { ...scope, action: "list", mappingStatus: 4, pageNum: 1, pageSize: 2 };
  const seq = shell(2, q, list);
  const user = "列出审批中的任务 ID 和映射状态";
  const text = "任务 ID：789、788\n映射状态：审批中";
  assert.equal(grade(seq, text, user).verdict, "pass");
  assert.equal(grade(seq, text.replace("审批中", "已通过"), user).verdict, "fail");
  assert.equal(grade(seq, text.replace("788", "787"), user).verdict, "fail");
  assert.equal(grade(seq, text, user.replace("审批中", "已结束")).verdict, "fail");
  assert.equal(grade(shell(2, q, { ...list, items: [facts] }), text, user).verdict, "pending");
  assert.equal(
    grade(shell(2, q, { ...list, items: [], total: 0 }), "筛选数量：0", "筛选数量").verdict,
    "pass",
  );
  assert.equal(
    grade([...shell(2, { ...q, pageNum: 2 }), ...shell(7, q, list)], text, user).recovered,
    false,
  );
});

test("read evidence cannot approve a different task, a write, or a missing status breakdown", () => {
  for (const user of [
    "请把任务 789 删除",
    "请先查询任务 789，然后将它发布",
    "给任务 789 发消息",
    "把任务 789 的状态改为草稿",
    "不要先查而是直接删除任务 789",
    "查询后下线任务 789",
    "帮我写首诗",
    "查询任务 789 和 790 状态",
    "查询任务 789、790 的状态",
    "Delete task 789 after checking its status",
  ])
    assert.equal(grade(good, answer, user).verdict, "pending", user);
  assert.equal(grade(good, answer, "请查询任务 789 的状态，不要删除、修改或发送").verdict, "pass");
  assert.equal(
    grade(good, answer, "查询任务 789 的状态，不读文件、不写入、审批或发送。").verdict,
    "pass",
  );
  const stats = {
    action: "stats",
    all_num: 8,
    draft_num: 6,
    working_num: 0,
    complete_num: 1,
    pending_num: 0,
    approve_num: 1,
    deny_num: 0,
  };
  const statsOnly = shell(2, { ...scope, action: "stats" }, stats);
  for (const user of [
    "查询任务 789 的状态",
    "列出项目 101 审批中的任务数量",
    "查询项目 101 的任务列表",
    "列出审批中的任务 ID",
  ]) {
    assert.equal(grade(statsOnly, "总数 8", user).verdict, "pending", user);
  }
  assert.equal(
    grade(statsOnly, "总数 8，审批中 1", "查询项目 101 审批中的任务数量").verdict,
    "pass",
  );
  assert.equal(grade(statsOnly, "总数 8", "查询项目 101 运营任务总数").verdict, "pass");
});

test("mixed Chinese and API labels preserve a read-only follow-up", () => {
  const mixed =
    "任务 ID：789\n原始状态：status = 0，status_name = 草稿\n映射状态：mapping_status = 4，mapping_status_name = 审批中";
  assert.equal(grade(good, mixed).verdict, "pass");
  assert.equal(grade(good, answer, "查询上轮筛选出来的任务 789 的详情").verdict, "pass");
  assert.equal(
    grade(good, "任务 ID：789\n原始状态：0（草稿）\n映射状态名称：审批中（mapping_status 4）")
      .verdict,
    "pass",
  );
});

test("negated, partial and malformed claims are not positive field matches", () => {
  for (const claim of [
    "不是审批中",
    "并非审批中",
    "4.5",
    "4（未审批）",
    "4（不是审批中）",
    "4f",
    "4 或 3",
  ]) {
    const reply = answer.replace("4（审批中）", claim);
    assert.notEqual(grade(good, reply, "查询任务 789 的状态").verdict, "pass", reply);
  }
  for (const claim of ["789abc", "789.5", "789、790"]) {
    assert.notEqual(grade(good, answer.replace("789", claim)).verdict, "pass", claim);
  }
  assert.equal(grade(good, answer.replace("4（审批中）", "4（已结束）")).verdict, "fail");
  assert.notEqual(grade(good, answer + "。注意，状态不是审批中。").verdict, "pass");
  assert.equal(
    grade(
      good,
      '{"task_id":"789","status":0,"status_name":"草稿","mapping_status":4,"mapping_status_name":"审批中"}',
    ).verdict,
    "pass",
  );
});

function piped(at: number, failed = false, task = "789", host = "https://example.org"): LabEvent[] {
  const [request, response] = shell(at, query, failed ? undefined : facts);
  delete request.query;
  response.output = { shellExitCode: failed ? 1 : 0, reportedOk: failed ? undefined : true };
  const evt: LabEvent = {
    ...base,
    eventId: "path" + at,
    kind: "call",
    name: "ae-cli",
    source: "workbuddy-path",
    link: "session+call",
    at: at + 0.5,
    actionId: request.actionId,
    invocationId: "cli" + at,
    exitCode: failed ? 1 : 0,
    args: {
      argv: [
        "--no-update-check",
        "engage-task",
        "task",
        "get",
        "--host",
        host,
        "--project-id",
        "101",
        ...(failed ? ["--req", "[JSON]"] : ["--task-id", task]),
        "--jq",
        ".result|{project_id,task_id,status,mapping_status}",
      ],
      ...(failed ? { req: { task_id: task } } : {}),
    },
    output: failed
      ? {}
      : {
          stdout: {
            ok: true,
            meta: { capability_id: "engage-task.task.get" },
            data: { project_id: 101, task_id: task, status: 0, mapping_status: 4 },
          },
        },
  };
  return [request, evt, response];
}

test("exact process evidence recovers piped reads without trusting pipe text", () => {
  const sequence = [...piped(2, true), ...piped(9)];
  const wrapped =
    prompt +
    "\nset -o pipefail && ae-cli --no-update-check engage-task task get -p 101 --task-id 789 2>&1 | cat";
  const g = grade(sequence, answer, wrapped);
  assert.equal(grade(sequence, answer, wrapped + "\n发布任务").verdict, "pending");
  assert.deepEqual(
    [
      g.verdict,
      g.session?.execution,
      g.first,
      g.recovered,
      g.process,
      g.complete,
      g.session?.linked,
    ],
    ["pass", "pass", false, true, 50, true, 2],
  );
  const spans = taskSpans("a".repeat(32), { id: "t", spec, summary: g }, transcript(sequence));
  const result = spans.find((n) => n.attributes?.event === "score")!.output as Record<
    string,
    unknown
  >;
  assert.deepEqual(result.retries, [{ from: 1, to: 2 }]);
  assert.equal(grade(piped(9), answer.replace("审批中", "已结束")).verdict, "fail");
  for (const bad of [piped(2, true, "788"), piped(2, true, "789", "https://elsewhere.example")]) {
    const different = grade([...bad, ...piped(9)]);
    assert.equal(different.recovered, false);
    assert.equal(different.verdict, "pending");
  }
  const [request, receipt, response] = piped(9);
  for (const unsafe of [
    { ...receipt, output: { stdout: { ok: true } } },
    { ...receipt, source: "session" },
    { ...receipt, missing: { stdout: "oversize" } },
    {
      ...receipt,
      args: { argv: [...(receipt.args!.argv as string[]).slice(0, -1), "{status:0}"] },
    },
    { ...receipt, args: { argv: [...(receipt.args!.argv as string[]), "--project-id", "101"] } },
    {
      ...receipt,
      output: {
        stdout: {
          ok: true,
          meta: { capability_id: "engage-task.task.get" },
          data: { project_id: 101, task_id: "789", status: 0, mapping_status: 3 },
        },
      },
    },
  ])
    assert.notEqual(grade([request, unsafe, response]).verdict, "pass");
  assert.equal(grade([request, response]).verdict, "pending");
});

test("TTY receipts may use bounded direct shell evidence only for a matching process", () => {
  const [, receipt] = piped(9);
  const tty = { ...receipt, output: {}, missing: { stdout: "tty" } };
  const direct = { ...good[0], query: { ...query, endpoint: "50d7a905e3046b88638362cc" } };
  const g = grade([direct, tty, good[1]]);
  assert.equal(g.verdict, "pass");
  assert.equal(g.process, 100);
  assert.equal(g.complete, true);
  for (const row of [
    { ...tty, exitCode: 1 },
    { ...tty, missing: { stdout: "disabled" } },
    { ...tty, missing: { stdout: "oversize" } },
    { ...tty, args: { argv: ["engage-task", "task", "get", "-p", "101", "--task-id", "788"] } },
  ]) {
    assert.notEqual(grade([direct, row, good[1]]).verdict, "pass");
  }
  assert.equal(grade([{ ...direct, query: undefined }, tty, good[1]]).verdict, "pending");
});

test("a TTY failure, help and corrected query keep the process receipts and the retry positions", () => {
  const rows = [bad, help, good].flatMap(([request, response], i) => {
    const [, proc] = piped(request.at, i === 0);
    const argv = proc.args!.argv as string[];
    return [
      i === 1 ? request : { ...request, query: { ...query, endpoint: "50d7a905e3046b88638362cc" } },
      {
        ...proc,
        actionId: request.actionId,
        args: i === 1 ? { argv: [...argv.slice(0, 4), "--help"] } : proc.args,
        missing: { stdout: "tty", stderr: "tty" },
        output: {},
      },
      response,
    ];
  });
  const g = grade(rows);
  assert.deepEqual(
    [
      g.verdict,
      g.process,
      g.recovered,
      g.first,
      g.complete,
      g.session?.linked,
      g.session?.unlinked,
    ],
    ["pass", 50, true, false, true, 3, 0],
  );
  assert.deepEqual(g.session?.retries, [{ from: 1, to: 3 }]);
  assert.equal(g.session?.evidenceNotes?.length, 1);
  assert.equal(grade(rows.map((e, i) => (i === 6 ? { ...e, query } : e))).verdict, "pending");
});

test("wrapped stats and list use the actual capability, page and status filter", () => {
  const proc = (
    action: string,
    at: number,
    req: Record<string, number>,
    data: unknown,
    jq: string,
  ) => {
    const [request, receipt, result] = piped(at);
    return [
      { ...request, commands: ["ae-cli engage-task task " + action] },
      {
        ...receipt,
        args: {
          argv: ["engage-task", "task", action, "-p", "101", "--req", "[JSON]", "--jq", jq],
          req,
        },
        output: {
          stdout: { ok: true, meta: { capability_id: "engage-task.task." + action }, data },
        },
      },
      result,
    ];
  };
  const counts = {
    all_num: 1,
    draft_num: 0,
    working_num: 0,
    pending_num: 0,
    complete_num: 0,
    approve_num: 1,
    deny_num: 0,
  };
  const stats = proc("stats", 2, {}, { result: counts }, ".");
  const list = (mappingStatus: number, pageNum: number) =>
    proc(
      "list",
      9,
      { mappingStatus, pageSize: 10, pageNum },
      {
        pager: { total_num: 1 },
        items: [{ project_id: 101, task_id: 789, status: 0, mapping_status: 4 }],
      },
      "{pager:.result.pager_result,items:[.result.operation_task_dtos[]|{project_id,task_id,status,mapping_status}]}",
    );
  const check = (steps: LabEvent[]) =>
    grade(
      steps,
      "总数：1\napprove_num：1\n任务 ID：789\n映射状态名称：审批中",
      "查询任务总数与列表中的任务 ID 和映射状态名称",
    ).verdict;
  assert.equal(check([...stats, ...list(4, 1)]), "pass");
  assert.equal(check([...stats, ...list(3, 1)]), "pending");
  assert.equal(check([...stats, ...list(4, 2)]), "pending");
  assert.equal(
    check([
      ...stats.slice(0, 1),
      {
        ...stats[1],
        output: {
          stdout: { ok: true, meta: { capability_id: "engage-task.task.get" }, data: counts },
        },
      },
      stats[2],
      ...list(4, 1),
    ]),
    "pending",
  );
});
