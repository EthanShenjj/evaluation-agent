import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { traceRequest } from "../lib/trace-http";
import { otlpExport } from "../lib/otlp";
import { cleanupFixture } from "./cleanup";
import { load, mutate } from "../lib/store";
import { recordSchema, type Run, type Workspace } from "../lib/engine";
import { Client } from "../sdk/typescript/index";
import type { Span } from "../sdk/typescript/index";

const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
process.env.EVAL_DATA_DIR = dir;
after(async () => {
  await cleanupFixture(dir);
  delete process.env.EVAL_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const traceId = "af".repeat(16);
const root = {
  traceId,
  spanId: "01".repeat(8),
  name: "parent",
  kind: "agent",
  startTime: 10,
  endTime: 100,
  agent: "helper",
  version: "v1",
  environment: "production",
};
const tool = {
  ...root,
  spanId: "02".repeat(8),
  parentSpanId: root.spanId,
  name: "lookup",
  kind: "tool",
  startTime: 15,
  endTime: 21,
  tokens: 14,
  cost: 0.01,
  input: { key: "product" },
};
const host = "127.0.0.1:3000";
function send(
  body: unknown,
  options: { path?: string; type?: string; origin?: string; gzip?: boolean } = {},
) {
  const path = options.path ?? "/api/traces";
  const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const headers: Record<string, string> = {
    host,
    "content-type": options.type ?? "application/json",
  };
  if (options.origin) headers.origin = options.origin;
  if (options.gzip) headers["content-encoding"] = "gzip";
  return traceRequest(
    new Request("http://" + host + path, {
      method: "POST",
      headers,
      body: new Uint8Array(options.gzip ? gzipSync(data) : data),
    }),
    path.startsWith("/v1"),
  );
}
function get(query: string) {
  return traceRequest(
    new Request("http://" + host + "/api/traces?" + query, { headers: { host } }),
  );
}
test("SDK 并行兄弟节点共享父节点、敏感字段隐藏、失败不吞掉业务异常", async () => {
  const client = new Client({ strict: true });
  const sent: Span[] = [];
  client.send = async (spans) => {
    sent.push(...spans);
    return { accepted: 1, duplicates: 0, traceIds: [] };
  };
  const call = client.observe("lookup", "tool", async (n: number) => {
    if (!n) throw Error("business");
    return n * 2;
  });
  await client.span("parent", "agent", { apiKey: "secret" }, async (metrics) => {
    metrics.tokens = 20;
    assert.deepEqual(await Promise.all([call(1), call(2)]), [2, 4]);
    await assert.rejects(call(0), /business/);
  });
  assert.equal(sent.length, 4);
  assert.equal(sent[2].status, "error");
  assert.equal(sent[3].tokens, 20);
  assert(!JSON.stringify(sent).includes("secret"));
  assert(
    sent
      .slice(0, 3)
      .every((s) => s.parentSpanId === sent[3].spanId && s.traceId === sent[3].traceId),
  );
});
test("入站校验、乱序合并、项目隔离、幂等及 OTLP JSON / Protobuf", async () => {
  assert.equal((await send({ spans: [root] }, { origin: "https://example.org" })).status, 403);
  assert.equal((await send({ spans: [root] }, { type: "text/plain" })).status, 415);
  assert.equal((await send({ spans: [{ ...root, endTime: 1 }] })).status, 400);
  assert.equal((await send(Buffer.alloc(4194305), { gzip: true })).status, 413);
  assert.equal((await send({ spans: [tool] })).status, 200);
  assert.equal((await send({ spans: [{ ...root, parentSpanId: tool.spanId }] })).status, 400);
  const attempts = await Promise.all(
    [1, 2].map(async () => (await send({ spans: [root] })).json()),
  );
  assert.equal(attempts[0].accepted + attempts[1].accepted, 1);
  assert.equal((await send({ spans: [{ ...tool, cost: 1 }] })).status, 400);
  const detail = await (await get("id=" + traceId)).json();
  assert.equal(detail.summary.tokens, 14);
  assert.equal(detail.spans[0].name, "parent");
  assert.equal((await get("space=demo&id=" + traceId)).status, 404);
  assert.equal((await (await get("environment=production&q=helper")).json()).items.length, 1);
  assert.equal((await (await get("environment=test")).json()).items.length, 0);
  assert.equal((await (await get("agent=helper&version=v2")).json()).items.length, 0);
  const id = "cd".repeat(16);
  const span = {
    traceId: id,
    spanId: root.spanId,
    name: "Chat",
    startTimeUnixNano: "1000000000",
    endTimeUnixNano: "1001000000",
    status: { code: 2, message: "stub" },
    attributes: [
      { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
      { key: "gen_ai.usage.input_tokens", value: { intValue: "42" } },
      { key: "gen_ai.usage.output_tokens", value: { intValue: "1" } },
    ],
  };
  const otlp = {
    resourceSpans: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: "demo" } }] },
        scopeSpans: [{ spans: [span] }],
      },
    ],
  };
  const json = await send(otlp, { path: "/v1/traces" });
  assert.deepEqual(await json.json(), {});
  const proto = JSON.parse(JSON.stringify(otlp));
  Object.assign(proto.resourceSpans[0].scopeSpans[0].spans[0], {
    traceId: Buffer.from(id, "hex"),
    spanId: Buffer.from(root.spanId, "hex"),
  });
  const bytes = Buffer.from(otlpExport.encode(otlpExport.fromObject(proto)).finish());
  const res = await send(bytes, { type: "application/x-protobuf", path: "/v1/traces", gzip: true });
  assert.equal(res.status, 200);
  assert.equal((await res.arrayBuffer()).byteLength, 0);
  const result = await (await get("id=" + id)).json();
  assert.equal(result.spans[0].kind, "llm");
  assert.equal(result.summary.agent, "demo");
  assert.equal(result.summary.tokens, 43);
  assert.equal(result.summary.failed, true);
  assert.equal(result.summary.startTime, 1000);
});
test("环境内版本唯一、嵌套轨迹评分、自动错题去重与历史快照", async () => {
  const action = (type: string, data: unknown) => mutate("local", { type, data });
  const a = { name: "A", version: "v1", model: "m" };
  await action("agent", a);
  await assert.rejects(action("agent", { ...a, environment: "test" }), /存在/);
  const agentId = (await action("agent", { ...a, environment: "production" })).id;
  const c = {
    id: "C1",
    input: "question",
    expected: { answer: "yes" },
    required: ["lookup"],
    origin: { traceId, spanId: root.spanId },
  };
  const datasetId = (
    await action("dataset", {
      name: "Bench",
      category: "benchmark",
      autoFailures: true,
      cases: [c],
    })
  ).id;
  const record = {
    caseId: c.id,
    outcome: { answer: "no" },
    spans: [root, tool],
    ms: 90,
    tokens: 14,
    cost: 0.01,
  };
  assert(
    !recordSchema.safeParse({ ...record, trace: [], attempt: 1, spans: [root, root] }).success,
  );
  const run = () =>
    action("run", {
      name: "trial",
      datasetId,
      agentId,
      mode: "import",
      k: 2,
      records: [1, 2].map((attempt) => ({ ...record, attempt })),
    });
  const [first] = await Promise.all([run(), run()]);
  const report = (await load("local", first.id)) as Run;
  assert.equal(report.agent.environment, "production");
  assert.equal(report.trials[0].trace[0].tool, "lookup");
  assert.equal(report.trials[0].spans?.[1].parentSpanId, root.spanId);
  const state = (await load("local")) as Workspace;
  const mistakes = state.datasets.filter((d) => d.category === "mistakes");
  assert.equal(mistakes.length, 1);
  const wrong = mistakes[0];
  assert.equal(wrong.version, 1);
  assert.equal(wrong.cases.length, 1);
  assert.equal(wrong.cases[0].expected.answer, "yes");
  assert.equal(wrong.cases[0].origin?.traceId, traceId);
  const regression = (
    await action("dataset", { category: "regression", name: "Reg", cases: wrong.cases })
  ).id;
  await mutate("local", {
    type: "reviseDataset",
    id: regression,
    data: { name: "Reg", cases: [] },
  });
  assert.equal(((await load("local")) as Workspace).datasets[0].category, "regression");
  assert.equal(((await load("local", first.id)) as Run).dataset.cases.length, 1);
});
