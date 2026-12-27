import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { cleanupFixture } from "./cleanup";
import { openProject } from "../lib/store";
import { traceQuery, traceKey, saveTraces, MAX_BYTES } from "../lib/trace-store";
import { storage } from "../lib/storage";
import { ingest } from "../lib/ingest";
import { detailInterval, type TraceSpan, spanTree, summarizeTrace } from "../lib/traces";
import fields from "../sdk/python/tests/redaction.json";

const traceId = "a".repeat(32),
  rootId = "b".repeat(16);
const root: TraceSpan = {
  spanId: rootId,
  name: "agent",
  type: "agent",
  status: "success",
  startMs: 100,
  endMs: 300,
};
const call: TraceSpan = {
  spanId: "c".repeat(16),
  name: "lookup",
  type: "tool",
  parentSpanId: rootId,
  status: "error",
  startMs: 120,
  endMs: 150,
  error: "fail",
  costUsd: 0.01,
  totalTokens: 30,
};

test("根步骤与内部错误独立，嵌套用量不重复统计，未知值保持空", () => {
  const data = summarizeTrace(traceId, [root, call]);
  assert.equal(data.count, 2);
  assert.equal(data.errors, 1);
  assert.equal(data.status, "success");
  assert.equal(data.duration, 200);
  assert.equal(data.tokens, 30);
  assert.equal(data.costUsd, 0.01);
  assert.equal(summarizeTrace(traceId, [root]).tokens, undefined);
  assert.equal(summarizeTrace(traceId, [{ ...root, totalTokens: 31 }, call]).tokens, 31);
  assert.equal(summarizeTrace(traceId, [call]).status, "partial");
  assert.deepEqual(
    spanTree([call, root]).map((x) => x.depth),
    [0, 1],
  );
});

test("根节点先结束时继续读取迟到步骤，补齐后停止，永久缺失时退避并截止", () => {
  for (const status of ["success", "error"] as const) {
    const done = { ...root, status };
    const partial = summarizeTrace(traceId, [done, { ...call, status: "running", endMs: undefined }]);
    partial.lastSeen = 1000;
    assert.equal(detailInterval(partial, 1000), 2000);
    assert.equal(detailInterval(partial, 31000), 5000);
    assert.equal(detailInterval(partial, 121000), 15000);
    assert.equal(detailInterval(partial, 301000), 0);
    assert.equal(detailInterval(summarizeTrace(traceId, [done, call]), 1100), 0);
  }
});

test("REST/OTLP 鉴权、分批合并、幂等、项目隔离、脱敏及分页", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = dir;
  try {
    const { id: space } = await openProject("local");
    const demo = await openProject("demo");
    const { token } = await traceKey(space, { action: "create" });
    assert.ok(token);
    const post = (data: unknown, auth = token, otlp = false, compressed = false) => {
      const json = JSON.stringify(data);
      return ingest(
        new Request("http://localhost/" + (otlp ? "v1/traces" : "api/v1/traces") + "?space=demo", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + auth,
            "Content-Encoding": compressed ? "gzip" : "identity",
          },
          body: compressed ? new Uint8Array(gzipSync(json)) : json,
        }),
        otlp,
      );
    };
    const detail = (id = traceId) => traceQuery(space, new URLSearchParams({ id }));
    const attributes = Object.fromEntries([
      ...fields.sensitive.map((key) => [key, "hidden"]),
      ...fields.ordinary.map((key) => [key, 7]),
    ]);
    const first = {
      traceId,
      agent: "测试",
      sessionId: "case-61",
      spans: [
        { ...call, input: { apiKey: "hidden", nested: [attributes], text: token },
          attributes, events: [{ name: "event", timeMs: 130, attributes }] },
      ],
    };
    const second = { traceId, agent: "测试", sessionId: "case-61", spans: [root] };
    assert.equal((await post(first, "bad")).status, 401);
    assert.equal((await post(first)).status, 200);
    const partial = await detail();
    assert.equal(partial.partial, true);
    assert.equal(JSON.stringify(partial).includes("hidden"), false);
    for (const key of fields.sensitive)
      assert.equal(partial.spans[0].attributes[key], "[REDACTED]", key);
    for (const key of fields.ordinary) assert.equal(partial.spans[0].attributes[key], 7, key);
    assert.equal(JSON.stringify(partial).includes(token), false);
    assert.equal((await traceQuery(demo.id, new URLSearchParams())).total, 0);
    await assert.rejects(traceQuery(demo.id, new URLSearchParams({ id: traceId })));
    const merged = await Promise.all([post(second), post(first), post(second)]);
    assert.deepEqual(
      merged.map((r) => r.status),
      [200, 200, 200],
    );
    assert.equal((await detail()).partial, false);
    assert.equal((await detail()).spans.length, 2);
    assert.equal((await post({ ...second, spans: [{ ...root, name: "conflict" }] })).status, 400);
    assert.equal((await detail()).name, root.name);
    assert.equal((await post({ ...second, traceId: "0".repeat(32) })).status, 400);
    assert.equal((await post({ ...second, spans: [{ ...root, endMs: 10 }] })).status, 400);
    assert.equal(
      (
        await post({
          ...second,
          traceId: "d".repeat(32),
          spans: [call, { ...root, parentSpanId: call.spanId }],
        })
      ).status,
      400,
    );
    assert.equal((await post("x".repeat(MAX_BYTES), token, false, true)).status, 413);
    const otelId = "e".repeat(32);
    const otlp = {
      resourceSpans: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "native" } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: otelId,
                  spanId: rootId,
                  name: "chat",
                  status: { code: 1 },
                  startTimeUnixNano: "1000000000",
                  endTimeUnixNano: "1100000000",
                  attributes: [
                    ...fields.sensitive.map((key) => ({ key, value: { stringValue: "test-secret" } })),
                    { key: "openinference.span.kind", value: { stringValue: "LLM" } },
                    { key: "llm.token_count.prompt", value: { intValue: "17" } },
                    {
                      key: "output.value",
                      value: { stringValue: '{"password":"test-secret","ok":true}' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    for (let i = 0; i < 2; i++) assert.equal((await post(otlp, token, true)).status, 200);
    const native = await detail(otelId);
    assert.equal(native.agent, "native");
    assert.equal(native.tokens, 17);
    assert.equal(native.spans[0].type, "llm");
    assert.equal(native.spans[0].output.ok, true);
    assert.equal(JSON.stringify(native).includes("test-secret"), false);
    assert.equal(native.duration, 100);
    assert.equal(
      (await post({ resourceSpans: [{ scopeSpans: [{ spans: [{}] }] }] }, token, true)).status,
      400,
    );
    await saveTraces(
      space,
      Array.from({ length: 25 }, (_, i) => ({
        ...second,
        traceId: (i + 1).toString(16).padStart(32, "0"),
      })),
    );
    const page = await traceQuery(space, new URLSearchParams({ q: "case-61" }));
    assert.equal(page.total, 26);
    assert.equal(page.more, true);
    assert.equal(page.rows.length, 25);
    assert.ok(!("spans" in page.rows[0]));
    const last = await traceQuery(space, new URLSearchParams({ q: "case-61", offset: "25" }));
    assert.equal(last.rows.length, 1);
    assert.equal(last.more, false);
    assert.ok(!page.rows.some((r: { traceId: string }) => r.traceId === last.rows[0].traceId));
    const liveId = "f".repeat(32);
    const running = { ...root, status: "running", endMs: undefined, revision: 1 };
    const tool = { ...call, status: "running", endMs: undefined, error: undefined };
    const update = (...spans: unknown[]) => post({ traceId: liveId, platform: "LangGraph", spans });
    const view = (status = "") =>
      traceQuery(space, new URLSearchParams({ platform: "LangGraph", status }));
    assert.equal((await update({ ...root, status: "running" })).status, 400);
    assert.equal((await update({ ...running, status: "success" })).status, 400);
    assert.equal((await update(running, tool)).status, 200);
    assert.deepEqual((await detail(liveId)).current, ["lookup"]);
    assert.equal((await view()).running, 1);
    assert.equal((await view()).p95, null);
    await storage().db.query(
      "UPDATE ek_traces SET summary=jsonb_set(summary,'{lastSeen}','0') WHERE space=$1 AND id=$2",
      [space, liveId],
    );
    assert.equal((await detail(liveId)).status, "stale");
    assert.equal((await view("stale")).total, 1);
    assert.equal((await view("running")).total, 0);
    await post({ traceId: liveId, heartbeat: true });
    assert.equal((await detail(liveId)).status, "running");
    await update({ ...running, status: "paused", revision: 2 });
    await update(running);
    assert.equal((await view("paused")).total, 1);
    await update({ ...running, revision: 3 }, call);
    assert.equal((await detail(liveId)).status, "running");
    assert.equal((await update(root, call)).status, 200);
    assert.equal((await update(running, tool)).status, 200);
    assert.equal((await detail(liveId)).status, "success");
    assert.equal((await view()).p95, 200);
    assert.equal((await update({ ...root, status: "error" })).status, 400);
    await traceKey(space, { action: "revoke", suffix: token.slice(-8) });
    assert.equal((await post(first)).status, 401);
  } finally {
    await cleanupFixture(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});
