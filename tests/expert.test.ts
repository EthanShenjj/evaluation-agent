import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { archive } from "../lib/archive";
import assert from "node:assert/strict";
import { setup } from "./fixtures/quality-project";
import { expertQuery, expertCommand } from "../lib/expert-store";
import { verifyExpertTasks } from "../lib/expert-tasks";
import {
  aggregate,
  combined,
  measure,
  machineResult,
  type Analysis,
  type Board,
  type Finding,
  type Dimension,
  type Verdict,
} from "../lib/expert";
import { mutate, load } from "../lib/store";
import { project } from "../lib/storage";
import { jobs, drain, jobCommand } from "../lib/jobs";
import type { Run } from "../lib/engine";

const dimensions: Dimension[] = [
  {
    title: "执行正确",
    guide: "与要求一致",
    source: "rule",
    match: "status",
    required: true,
    threshold: 75,
  },
  {
    title: "解释",
    guide: "解释清楚",
    source: "judge",
    match: "说明",
    required: false,
    threshold: 75,
  },
];
test("人人按原始票两两统计，人机按仲裁统计，未知与未映射不计入分母", () => {
  const rows: Finding[] = (["pass", "pass", "fail", "fail", "unknown"] as Verdict[]).map(
    (human, idx) => {
      const machine: Verdict = idx % 2 ? "fail" : "pass";
      return {
        idx,
        caseId: String(idx),
        attempt: 1,
        human,
        machine,
        final: combined("mixed", human, machine),
        labels: [human, "pass"],
        automatic: [machine, "unknown"],
        votes: [human, "pass", "fail"].map((v) => ({ labels: [v as Verdict, "pass"], note: "" })),
      };
    },
  );
  const { overall: m, dimensions: ds, passed, undecided } = measure(rows, dimensions);
  assert.deepEqual(
    [m.bothPass, m.bothFail, m.falsePass, m.falseFail, m.known, m.unknown],
    [1, 1, 1, 1, 4, 1],
  );
  assert.deepEqual([m.agree, m.pairs, m.pairUnknown, passed, undecided], [4, 13, 2, 1, 1]);
  assert.equal(ds[1].known, 0);
  assert.equal(aggregate(dimensions, ["pass", "fail"]), "pass");
  assert.equal(combined("expert", "pass", "fail"), "pass");
  assert.equal(combined("mixed", "unknown", "fail"), "fail");
  const run = {
    dataset: { cases: [{ id: "a", expected: { status: "draft" } }] },
    rubric: {},
  } as unknown as Run;
  const r = machineResult(
    run,
    {
      caseId: "a",
      checks: [],
      passed: true,
      judge: { details: [{ name: "说明", score: 3 }] },
    } as unknown as Run["trials"][number],
    dimensions,
  );
  assert.deepEqual(r.automatic, ["unknown", "pass"]);
});

test("专家评测 · 隔离项目端到端", async (t) => {
  const { p, close } = await setup();
  t.after(close);
  const send = (type: string, args: object = {}) =>
    expertCommand(p, { type, ...args }) as Promise<any>;
  const query = (id: string, compare?: string) =>
    expertQuery(
      p,
      new URLSearchParams({ view: "expertAnalysis", id, ...(compare ? { compare } : {}) }),
    ) as Promise<Analysis>;
  const board = () =>
    expertQuery(p, new URLSearchParams({ view: "expertBoard" })) as Promise<Board>;
  const [a, b, c] = await Promise.all(
    ["评审甲", "评审乙", "仲裁丙"].map((name) => send("expertPerson", { name })),
  );
  const base = { name: "业务质量", dimensions };
  const s = await send("expertStandard", base);
  const assignment = {
    mode: "mixed",
    standardId: s.id,
    reviewers: [a.id, b.id],
    arbiter: c.id,
    sample: "risk",
    count: 1,
  };
  const { id: agentId } = await mutate("local", {
    type: "agent",
    data: { name: "待保密版本", version: "v1", model: "fixture-model" },
  });
  const { id: datasetId } = await mutate("local", {
    type: "dataset",
    data: {
      name: "盲评题库",
      cases: ["A", "B"].map((id) => ({
        id,
        input:
          id === "A"
            ? JSON.stringify({ request: "输入A", accessToken: "fixture-secret" })
            : "输入B",
        expected: { status: "draft" },
      })),
    },
  });
  const row = (caseId: string, status: string) => ({
    caseId,
    attempt: 1,
    outcome: { status },
    trace: [],
    ms: 1,
    tokens: 0,
    cost: 0,
  });
  const data = {
    name: "敏感实验名",
    agentId,
    datasetId,
    mode: "import",
    k: 1,
    records: [row("A", "draft"), row("B", "sent")],
  };
  async function run(payload: object, expert?: object) {
    const { job } = await jobCommand(p, {
      type: "enqueue",
      data: { type: "run", data: payload },
      expert,
    });
    await drain(p);
    const finished = (await jobs(p)).find((x) => x.id === job.id)!;
    assert.equal(finished.state, "completed", JSON.stringify(finished));
    return (await load("local", finished.versions[0].reportId)) as Run;
  }
  const r = await run(data, assignment);
  const runId = r.id,
    id = r.expert!.taskId;
  const get = (key: string) => send("expertItem", { id, key });
  const ballot = (key: string, labels: string[], revision = 0) => ({
    id,
    key,
    labels,
    revision,
    note: "检查证据",
    position: 0,
    submit: true,
  });
  await t.test("历史报告分配校验、标准版本保护、跨项目隔离和评审码轮换", async () => {
    const create = (patch: object) =>
      send("expertCreate", { name: "重新评审", runId, assignment: { ...assignment, ...patch } });
    await assert.rejects(create({ arbiter: a.id }), /不能兼任/);
    await assert.rejects(create({ reviewers: [a.id, a.id] }), /不能重复/);
    await assert.rejects(create({ count: 3 }), /不能超过/);
    await assert.rejects(create({ standardId: b.id }), /当前项目/);
    await assert.rejects(
      expertCommand(project("demo"), { type: "expertInbox", key: a.key }),
      /无效/,
    );
    const stale = a.key;
    a.key = (await send("expertRotate", { id: a.id })).key;
    await assert.rejects(get(stale), /无效/);
    await send("expertStandard", { ...base, previous: s.id });
    await assert.rejects(send("expertStandard", { ...base, previous: s.id }), /版本/);
    const x = await board();
    assert.deepEqual(
      x.standards.map((s) => s.version),
      [2, 1],
    );
    assert.equal(x.tasks[0].total, 1);
    assert(!JSON.stringify(x).includes("ekx_"));
    const one = await create({ sample: "random" });
    await send("expertCancel", one);
    await assert.rejects(send("expertItem", { ...one, key: a.key }), /已结束/);
    await assert.rejects(send("expertFreeze", { ...one, name: "无效" }));
  });
  await t.test("盲评只发被分配的失败样本，不暴露机器分、版本、成员和其他评审", async () => {
    const inbox = await send("expertInbox", { key: a.key });
    assert.equal(inbox.tasks.length, 1);
    assert(!JSON.stringify(inbox).includes(data.name));
    const first = await get(a.key);
    assert.equal(first.evidence.input, "输入B");
    assert.doesNotMatch(
      JSON.stringify(first),
      /待保密版本|fixture-model|评审乙|judge|passed|votes|checks|standardId/,
    );
    await assert.rejects(get(c.key), /未分配/);
    await assert.rejects(query(id), /全部/);
    const draft = { ...ballot(a.key, ["pass", ""]), submit: false };
    await send("expertVote", draft);
    assert.deepEqual((await get(a.key)).draft.labels, ["pass", ""]);
    await assert.rejects(send("expertVote", draft), /变化/);
    await assert.rejects(send("expertVote", { ...draft, revision: 1, submit: true }), /逐项/);
    await assert.rejects(
      send("expertVote", { ...ballot(a.key, ["fail", "pass"], 1), note: "" }),
      /依据/,
    );
    await send("expertVote", ballot(a.key, ["pass", "pass"], 1));
    assert.equal((await get(b.key)).votes, undefined);
    assert.equal((await send("expertInbox", { key: a.key })).tasks.length, 0);
    const same = ballot(b.key, ["fail", "pass"]);
    const results = await Promise.allSettled([send("expertVote", same), send("expertVote", same)]);
    assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  });
  await t.test("只允许仲裁争议项，最终标签与自动结果独立，校准只复用同一份执行证据", async () => {
    const conflict = await get(c.key);
    assert.equal(conflict.votes.length, 2);
    assert.doesNotMatch(JSON.stringify(conflict.votes), /评审甲|评审乙|person_id/);
    await assert.rejects(query(id), /全部/);
    await assert.rejects(send("expertVote", ballot(c.key, ["pass", "fail"])), /一致项/);
    await send("expertVote", ballot(c.key, ["pass", "pass"]));
    const x = await query(id);
    assert.equal(x.task.state, "complete");
    assert.equal(x.standard.version, 1);
    assert.equal(x.metrics.overall.falseFail, 1);
    assert.equal(x.metrics.disputes, 1);
    assert.equal(x.rows[0].final, "fail");
    assert.equal(x.rows[0].human, "pass");
    assert.deepEqual(x.rows[0].automatic, ["fail", "unknown"]);
    await assert.rejects(send("expertCancel", { id }));
    const other = await run({ ...data, name: "复用" });
    await assert.rejects(query(id, other.id), /保存/);
    await send("expertFreeze", { id, name: "金标样本" });
    await assert.rejects(send("expertFreeze", { id, name: "改写" }));
    assert.equal((await query(id, other.id)).comparison?.after.overall.falseFail, 1);
    const changed = await run({
      ...data,
      name: "输出已变",
      records: [row("A", "draft"), row("B", "draft")],
    });
    await assert.rejects(query(id, changed.id), /相同/);
  });
  await t.test("多条任务保留独立进度，并发提交一致无需仲裁，结构化输入仍为脱敏文本", async () => {
    const { id: task } = await send("expertCreate", {
      name: "重新盲评",
      runId,
      assignment: { ...assignment, sample: "all" },
    });
    const first = await send("expertItem", { id: task, key: a.key });
    assert.equal(typeof first.evidence.input, "string");
    assert.equal(JSON.parse(first.evidence.input).accessToken, "[凭据]");
    const save = (key: string, position: number) =>
      send("expertVote", { ...ballot(key, ["pass", "pass"]), id: task, position });
    await assert.rejects(
      send("expertVote", { ...ballot(a.key, ["pass", "pass"]), id: task, note: b.key }),
      /凭据/,
    );
    await Promise.all([save(a.key, 0), save(b.key, 0)]);
    await assert.rejects(save(a.key, 0), /变化/);
    assert.equal((await send("expertItem", { id: task, key: a.key })).remaining, 1);
    await Promise.all([save(a.key, 1), save(b.key, 1)]);
    const result = await query(task);
    assert.equal(result.metrics.disputes, 0);
    assert.equal(result.metrics.overall.agree, 2);
    const list = await expertQuery(p, new URLSearchParams({ view: "expertProgress", runId }));
    assert(Array.isArray(list) && list.some((t) => t.id === task && t.state === "complete"));
    assert.deepEqual(await verifyExpertTasks(p.id), { total: 3, sets: 1 });
  });
  await t.test("专家模式可独立评开放题，单人直达完成，未决不冒充通过", async () => {
    const ds = await mutate("local", {
      type: "dataset",
      data: {
        name: "开放题",
        cases: [{ id: "A", input: "问题", reference: "依据充分", expected: {} }],
      },
    });
    const payload = { ...data, datasetId: ds.id, records: [row("A", "draft")] };
    await assert.rejects(jobCommand(p, { type: "enqueue", data: { type: "run", data: payload } }));
    const report = await run(payload, {
      mode: "expert",
      reviewers: [a.id],
      standardId: s.id,
      sample: "all",
      count: 1,
    });
    assert.equal(report.trials[0].reason, "需专家判定");
    const task = report.expert!.taskId;
    await send("expertVote", { ...ballot(a.key, ["unknown", "pass"]), id: task });
    const x = await query(task);
    assert.equal(x.metrics.undecided, 1);
    assert.equal(x.metrics.overall.known, 0);
    assert.equal(x.task.state, "complete");
  });
  await t.test(
    "跨评分器对比归档的同份执行，机器误拒降为零，重评和对比均不泄露人工标签",
    async (t) => {
      const calls: string[] = [];
      const server = createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        calls.push(body);
        const content = JSON.stringify({
          scores: [{ name: "说明", score: 3, reason: "fixture-score" }],
        });
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 18 } }),
        );
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => {
        server.closeAllConnections();
        server.close();
      });
      const address = server.address();
      assert(address && typeof address !== "string");
      const { id: connectionId } = await mutate("local", {
        type: "connection",
        apiKey: "fixture-judge",
        data: {
          protocol: "chat",
          name: "本机评审模型",
          model: "mock",
          url: "http://127.0.0.1:" + address.port + "/chat",
        },
      });
      const { id: datasetId } = await mutate("local", {
        type: "dataset",
        data: {
          name: "说明题",
          cases: [{ id: "Q", input: "说明处理结果", expected: {}, reference: "解释清晰" }],
        },
      });
      async function score(threshold: number, config?: object) {
        const { id: rubricId } = await mutate("local", {
          type: "rubric",
          data: {
            name: "阈值" + threshold,
            connectionId,
            threshold,
            dimensions: [{ name: "说明", description: "清晰", weight: 1 }],
          },
        });
        return run(
          { ...data, name: "对照" + threshold, datasetId, rubricId, records: [row("Q", "draft")] },
          config,
        );
      }
      const original = await score(80, {
        ...assignment,
        sample: "all",
        reviewers: [a.id],
        arbiter: undefined,
      });
      const task = original.expert!.taskId;
      const moved = await archive(p.id, true, Date.now() + 400 * 86400000);
      assert.equal(moved?.failed, 0);
      assert(moved?.scores);
      const item = await send("expertItem", { id: task, key: a.key });
      assert.doesNotMatch(JSON.stringify(item), /fixture-score|阈值80|judge/);
      await send("expertVote", {
        ...ballot(a.key, ["pass", "pass"]),
        id: task,
        note: "仅专家可见的理由",
      });
      await send("expertFreeze", { id: task, name: "评审一致性样本" });
      const updated = await score(70);
      const { comparison, rows } = await query(task, updated.id);
      assert.equal(rows[0].automatic[1], "pass");
      assert.equal(comparison?.before.overall.falseFail, 1);
      assert.equal(comparison?.after.overall.falseFail, 0);
      assert.equal(comparison?.after.overall.bothPass, 1);
    assert.equal(comparison?.before.passed, 0);
    assert.equal(comparison?.after.passed, 1);
      assert.equal(calls.length, 2);
      assert.doesNotMatch(calls.join(""), /仅专家可见的理由|业务质量|ekx_|评审甲|fixture-score/);
    },
  );
});
