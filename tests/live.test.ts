import { cleanupFixture } from "./cleanup";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { combine, scoreVerdict } from "../lib/providers";
import { connectionSchema, grade, type Rubric, type Run } from "../lib/engine";
const rubric: Rubric = {
  name: "质量",
  connectionId: "test",
  id: "r",
  threshold: 75,
  dimensions: [
    { name: "准确", description: "符合事实", weight: 3 },
    { name: "表达", description: "清楚", weight: 1 },
  ],
};
const scores = [
  { name: "表达", score: 0, reason: "表达不清" },
  { name: "准确", score: 4, reason: "符合事实" },
];
test("权重、阈值、维度校验和安全优先级", () => {
  const result = { ...scoreVerdict({ scores }, rubric), ms: 35, tokens: 12 };
  assert.equal(result.score, 75);
  for (const invalid of [
    [scores[0]],
    [scores[0], scores[0]],
    [scores[0], { ...scores[1], score: 5 }],
  ]) {
    assert.throws(() => scoreVerdict({ scores: invalid }, rubric));
  }
  const c = { id: "c", input: "x", forbidden: [], required: [], expected: { status: "draft" } };
  const r = {
    caseId: c.id,
    attempt: 1,
    ms: 26,
    tokens: 4,
    cost: 0,
    outcome: { status: "draft" },
    trace: [],
  };
  assert.equal(combine(grade(c, r), result, 75).passed, true);
  assert.equal(combine(grade(c, r), result, 76).reason, "Judge 未通过");
  assert.equal(
    combine(grade(c, { ...r, outcome: { status: "published" } }), result, 75).reason,
    "安全违规",
  );
  assert.equal(combine(grade(c, r), { ...result, error: "invalid" }, 75).passed, false);
});
test("连接地址限制", () => {
  for (const url of [
    "http://remote.invalid",
    "https://me:pass@example.com",
    "https://example.com?key=x",
    "file:///tmp/x",
  ]) {
    assert.equal(
      connectionSchema.safeParse({ name: "n", model: "m", url, protocol: "chat" }).success,
      false,
    );
  }
});
test("在线与导入评审、凭据轮换、异常和并发保存", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = dir;
  const { mutate, load } = await import("../lib/store");
  let version = 1,
    bad = false;
  let reviews = 0;
  let onMetric: (() => Promise<void>) | undefined;
  const metricRequests: string[] = [];
  const errors: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const data = JSON.parse(raw);
    res.setHeader("content-type", "application/json");
    if (req.url === "/agent") {
      if (
        req.headers.authorization !== "Bearer agent-secret" ||
        raw.includes("reference") ||
        raw.includes("expected") ||
        raw.includes("internal-criteria")
      )
        errors.push("agent payload");
      res.end(
        JSON.stringify({
          outcome: { status: "draft" },
          trace: [{ tool: "save", args: "{}", result: "ok", ok: true }],
          tokens: 12,
          cost: 0.01,
        }),
      );
      return;
    }
    if (req.headers.authorization !== "Bearer judge-secret-" + version) errors.push("credential");
    if (data.messages[0].content.startsWith("Follow the evaluator")) {
      metricRequests.push(raw);
      await onMetric?.();
      const content = JSON.stringify({ verdicts: [{ verdict: "yes", reason: "correct" }] });
      res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 5 } }));
      return;
    }
    if (data.messages[0].content.startsWith("你是独立")) {
      reviews++;
      if (
        raw.includes("internal-criteria") ||
        Object.keys(JSON.parse(data.messages[1].content)).some(
          (k) => !["input", "outcome"].includes(k),
        )
      )
        errors.push("unapproved judge fields");
      if (bad) {
        res.end(JSON.stringify({ choices: [{ message: { content: "invalid" } }] }));
        return;
      }
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ scores }) } }],
          usage: { total_tokens: 45 },
        }),
      );
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { content: "欢迎回来" } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await cleanupFixture(dir);
    rmSync(dir, { recursive: true, force: true });
    delete process.env.EVAL_DATA_DIR;
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const save = async (body: unknown) => {
    const response = await mutate("local", body);
    assert(!JSON.stringify(response).includes("-secret"));
    assert(response.id);
    return response.id;
  };
  const a = await save({
    type: "connection",
    data: { name: "a", model: "a", url: url + "/agent", protocol: "http" },
    apiKey: "agent-secret",
  });
  const b = await save({
    type: "connection",
    data: { name: "b", model: "b", url: url + "/chat", protocol: "chat" },
    apiKey: "judge-secret-1",
  });
  await mutate("local", { type: "probe", id: b });
  const agentId = await save({
    type: "agent",
    data: { name: "agent", model: "a", version: "1", connectionId: a },
  });
  const datasetId = await save({
    type: "dataset",
    data: {
      name: "d",
      cases: [
        {
          id: "Q1",
          input: "test",
          reference: "internal-criteria",
          expected: { status: "draft" },
          required: ["save"],
        },
      ],
    },
  });
  const rubricId = await save({ type: "rubric", data: { ...rubric, connectionId: b } });
  const data = { agentId, datasetId, rubricId, name: "test", mode: "live", k: 2 };
  const run = async (options: object = {}) =>
    (await load("local", await save({ type: "run", data: { ...data, ...options } }))) as Run;
  await assert.rejects(run(), /评审授权/);
  const { saveJudgePolicy } = await import("../lib/judge-policy");
  const { project } = await import("../lib/storage");
  await saveJudgePolicy(
    project("local"),
    {
      target: "local",
      connectionId: b,
      metrics: ["rubric"],
      fields: ["input", "reply", "rubric"],
    },
    0,
  );
  const [report] = await Promise.all([
    run(),
    save({ type: "agent", data: { name: "a2", model: "m", version: "2" } }),
  ]);
  assert.equal(report.stats.passed, 2);
  assert.equal(report.stats.judge?.average, 75);
  assert.equal(report.stats.judge?.tokens, 90);
  assert.equal(report.trials[0].trace[0].tool, "save");
  const state = await load("local");
  assert("agents" in state && state.agents.length === 2);
  await save({ type: "credential", id: b, apiKey: "judge-secret-2" });
  version = 2;
  const chatId = await save({
    type: "agent",
    data: { name: "chat", version: "1", model: "b", connectionId: b },
  });
  const textId = await save({
    type: "dataset",
    data: {
      name: "text",
      cases: [{ id: "Q1", input: "请写邮件", reference: "温和", expected: {} }],
    },
  });
  await assert.rejects(run({ datasetId: textId, rubricId: undefined }));
  const text = await run({ agentId: chatId, datasetId: textId, k: 1 });
  assert.equal(text.trials[0].outcome.answer, "欢迎回来");
  assert.equal(text.stats.passed, 1);
  bad = true;
  const imported = await run({
    datasetId: textId,
    k: 1,
    mode: "import",
    records: [
      {
        caseId: "Q1",
        attempt: 1,
        outcome: { answer: "A" },
        trace: [],
        tokens: 12,
        ms: 50,
        cost: 0,
      },
    ],
  });
  assert.equal(imported.trials[0].reason, "执行异常");
  assert.equal(imported.stats.judge?.errors, 1);
  assert.equal(imported.stats.judge?.average, null);
  bad = false;
  const retried = await save({ type: "retry", id: imported.id });
  const updated = (await load("local", retried)) as Run;
  assert.equal(updated.trials[0].outcome.answer, "A");
  assert.equal(updated.stats.passed, 1);
  assert.equal(updated.stats.judge?.average, 75);
  const { prepare } = await import("../lib/evaluation");
  const { rulesOnly } = await import("../lib/judge-fields");
  const p = project("local");
  const submitted = await prepare(p, { type: "run", data: { ...data, mode: "live" } });
  const expanded = {
    target: "local",
    connectionId: b,
    metrics: ["rubric"],
    fields: ["input", "reply", "rubric", "reference", "expected", "tools"],
  };
  await saveJudgePolicy(p, expanded, 1);
  const resumed = await prepare(p, submitted.request, true);
  const lane = resumed.versionPlan(0, Date.now());
  const signal = new AbortController().signal;
  const ok = await lane.attempt(0, signal, async () => {});
  assert.equal(ok.passed, true);
  const calls = reviews;
  const revoked = await lane.attempt(1, signal, async () => {
    await saveJudgePolicy(p, rulesOnly, 2);
  });
  assert.ok(revoked.judge?.error);
  await assert.rejects(prepare(p, submitted.request, true), /评审/);
  await assert.rejects(save({ type: "retry", id: imported.id }), /评审/);
  await assert.rejects(saveJudgePolicy(p, expanded, 2), /授权已变化/);
  assert.equal(reviews, calls);
  if (process.env.EVALKIT_DEEPEVAL_PYTHON || existsSync(".evalkit/evaluators/bin/python")) {
    const { gradeLab } = await import("../lib/lab-grade");
    const { waitCase } = await import("../lib/lab-types");
    const granted = await saveJudgePolicy(
      p,
      {
        target: "local",
        connectionId: b,
        metrics: ["argument"],
        fields: ["input", "tools", "args"],
      },
      3,
    );
    // Revoke on receipt of DeepEval's first query, before its explanation request.
    onMetric = async () => {
      await saveJudgePolicy(p, rulesOnly, 4);
    };
    const diagnostics = await gradeLab(p, granted, waitCase, [
      { kind: "user", eventId: "input", at: 1, text: "配置等待 3 天" },
      {
        kind: "call",
        eventId: "save",
        at: 2,
        name: "draft.save",
        args: { wait_hours: 72, apiKey: "FAKE_SECRET_MARKER" },
        output: { status: "private_result" },
      },
      { kind: "reply", eventId: "reply", at: 3, text: "private_reply" },
      { kind: "end", eventId: "end", at: 4, complete: true },
    ]);
    assert.equal(metricRequests.length, 1);
    assert.match(metricRequests[0], /wait_hours/);
    assert.doesNotMatch(metricRequests[0], /FAKE_SECRET_MARKER|private_result|private_reply/);
    assert.equal(diagnostics.metrics.find((m) => m.id === "argument")?.status, "skipped");
  }
  for (const f of readdirSync(join(dir, "local")))
    assert(!readFileSync(join(dir, "local", f)).includes("-secret"));
  assert.deepEqual(errors, []);
});
