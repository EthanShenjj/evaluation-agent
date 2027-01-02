import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openProject } from "../lib/projects";
import { labCommand, labRead } from "../lib/lab";
import { archive } from "../lib/archive";
import { storage } from "../lib/storage";
import { ingest, queryTraces } from "../lib/trace-store";
import { graphError, spanSchema, type Span } from "../lib/tracing";
import { backfillSessions, sessionTraceId, sessionTree } from "../lib/session-trace";
import { cleanupFixture } from "./cleanup";

test("session identities are scoped, bounded trees have no dangling parents", () => {
  const id = sessionTraceId("p", "workbuddy", "a");
  assert.notEqual(id, sessionTraceId("p", "codex", "a"));
  assert.notEqual(id, sessionTraceId("q", "workbuddy", "a"));
  const task: Span = {
    traceId: id,
    spanId: "1111111111111111",
    parentSpanId: id.slice(0, 16),
    name: "task",
    kind: "chain",
    status: "unset",
    startTime: 1,
    endTime: 9,
    attributes: { event: "task" },
  };
  const nodes = [
    task,
    ...Array.from(
      { length: 2100 },
      (_, i): Span => ({
        ...task,
        spanId: (i + 1).toString(16).padStart(16, "0"),
        parentSpanId: task.spanId,
        attributes: { event: "reply" },
      }),
    ),
  ];
  const tree = sessionTree(id, "a", nodes);
  assert.equal(tree.length, 2000);
  assert.equal(tree[0].attributes?.omitted, 102);
  assert.equal(graphError(tree), undefined);
  assert.equal(tree.filter((t) => !t.parentSpanId).length, 1);
});

test("live session, concurrent tasks, late receipt, archive, rescore, guarded import and backfill", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = dir;
  t.after(async () => {
    await cleanupFixture(dir);
    rmSync(dir, { recursive: true, force: true });
    delete process.env.EVAL_DATA_DIR;
  });
  const p = await openProject("local");
  const post = async (body: unknown, token?: string) =>
    labCommand(p, body, token ? "Bearer " + token : null, () =>
      assert.fail("unexpected external judge"),
    ) as Promise<any>;
  const { token } = await post({ type: "pair", label: "wb" });
  const config = {
    type: "configure",
    observe: true,
    hosts: ["workbuddy"],
    tools: ["ae-cli"],
    sessions: true,
  };
  await post(config);
  const epoch = (await post({ type: "scope" }, token)).session_epoch;
  const session = "f".repeat(32);
  const send = (observationId: string, events: unknown[], sessionEpoch = epoch) =>
    post(
      {
        type: "observe",
        host: "workbuddy",
        session,
        observationId,
        sessionEpoch,
        version: "5",
        environment: "enterprise",
        events,
      },
      token,
    );
  const user = { eventId: "u", kind: "user", at: 1, text: "hello foo@example.com", turnId: "a" };
  const finish = [
    { eventId: "a", kind: "reply", at: 8, text: "done", turnId: "a", final: true },
    { eventId: "e", kind: "end", at: 9, complete: true, turnId: "a" },
  ];
  const { id } = await send("one", [user]);
  const traceId = sessionTraceId(p.id, "workbuddy", session);
  const read = async () => {
    const result = await queryTraces(p.id, new URLSearchParams({ id: traceId }));
    assert.ok(result && "spans" in result);
    assert.equal(result.session, session);
    assert.equal(graphError(result.spans), undefined);
    assert.ok(result.spans.every((n) => spanSchema.safeParse(n).success));
    assert.ok(!JSON.stringify(result).includes("foo@example.com"));
    return result.spans;
  };
  assert.equal((await read()).length, 3);
  const shell = { kind: "shell", actionId: "bash", turnId: "a", name: "Bash" };
  const finish1 = [
    { ...shell, at: 2, eventId: "s", phase: "request", expected: 1 },
    { ...shell, at: 6, eventId: "r", phase: "result", ok: true },
    ...finish,
  ];
  await Promise.all([send("one", finish1), send("two", [user, ...finish])]);
  const before = await read();
  assert.equal(before.filter((n) => n.attributes?.event === "task").length, 2);
  assert.equal(before.filter((n) => n.attributes?.event === "score").length, 2);
  await send("one", finish1);
  assert.deepEqual(await read(), before);
  await assert.rejects(ingest(p.id, [before[0]]), /会话轨迹/);
  const call = {
    eventId: "c",
    kind: "call",
    name: "ae-cli",
    at: 3,
    durationMs: 2,
    invocationId: "i",
    actionId: "bash",
    turnId: "a",
    link: "session+call",
    exitCode: 0,
    ok: true,
    source: "workbuddy-path",
    args: { argv: ["--version"] },
    output: { stdout: "6.1.55", password: "never-store" },
  };
  await send("one", [call]);
  const live = await read();
  assert.ok(!JSON.stringify(live).includes("never-store"));
  assert.equal(
    live.find((n) => n.attributes?.event === "call")?.parentSpanId,
    live.find((n) => n.attributes?.event === "shell")?.spanId,
  );
  assert.equal(live.length, before.length + 1);
  await archive(p.id, true, Date.now() + 500 * 86400000);
  assert.deepEqual(await read(), live);
  const scenario = {
    id: "v",
    prompt: "version",
    tool: "ae-cli",
    args: { argv: ["--version"] },
    expected: { stdout: "6.1.55" },
    forbidden: [],
    category: "read",
    difficulty: "easy",
    write: false,
  };
  await post({ type: "rescore", id, scenario, advanced: false });
  const revised = await read();
  assert.equal(
    revised.find((n) => n.attributes?.event === "task" && n.attributes.taskId === id)?.status,
    "ok",
  );
  assert.deepEqual(revised.map((n) => n.spanId).sort(), live.map((n) => n.spanId).sort());
  const detail = await labRead(p, new URLSearchParams({ id }));
  assert.ok("scores" in detail && detail.traceId === traceId && detail.summary);
  const previous = await labRead(p, new URLSearchParams({ id, revision: "1" }));
  assert.ok("scores" in previous);
  assert.equal(previous.summary?.revision, 1);
  assert.equal(previous.spec.scenario, null);
  assert.ok(!previous.events.some((e) => e.eventId === "c"));
  const rescore = await labRead(
    p,
    new URLSearchParams({ id, revision: String(detail.summary.revision) }),
  );
  assert.ok("scores" in rescore);
  assert.equal(rescore.spec.scenario?.id, scenario.id);
  await storage().db.query("DELETE FROM ek_traces WHERE space=$1 AND id=$2", [p.id, traceId]);
  await backfillSessions();
  assert.deepEqual((await read()).map((n) => n.spanId).sort(), revised.map((n) => n.spanId).sort());
  await post({ ...config, sessions: false });
  await assert.rejects(send("three", [user]));
  await post(config);
  const nextEpoch = (await post({ type: "scope" }, token)).session_epoch;
  assert.notEqual(epoch, nextEpoch);
  await assert.rejects(send("stale", [user]));
  await send("fresh", [user], nextEpoch);
  assert.equal((await read()).filter((n) => n.attributes?.event === "task").length, 3);
});
