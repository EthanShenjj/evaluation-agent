import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./fixtures/workbuddy/remote";
import { cloudMock } from "./fixtures/workbuddy/cloud";
import { connect } from "../lib/workbuddy/acp";
import { nativeFile } from "../lib/workbuddy/native";
import { exchange, readOnly, checkedUrl } from "../lib/workbuddy/transport";
import { AutoError } from "../lib/workbuddy/official";
test("ACP 只接受本次会话、合并工具、按上限断开，不转交凭据或下载越界文件", async (t) => {
  const { state, origin } = await setup(t);
  const { handle, obs } = cloudMock(() => "完成✅");
  state.onApi = handle;
  obs.tasks.set("one", []);
  const ticket = { link: origin + "/one/acp", sessionId: "one", token: "fixture-ticket" };
  const signal = AbortSignal.timeout(20000);
  const run = async () => {
    const rpc = await connect(ticket, signal);
    try {
      return await rpc.prompt("question", 1);
    } finally {
      rpc.close();
    }
  };
  obs.tools = true;
  const out = await run();
  assert.equal(out.text, "完成✅");
  assert.deepEqual(out.turn.tools, ["lookup", "lookup"]);
  assert.doesNotMatch(JSON.stringify(out), /ignore|secret/);
  obs.wrongSession = true;
  await assert.rejects(run);
  obs.wrongSession = false;
  obs.oversized = true;
  await assert.rejects(run);
  let touched = 0;
  state.onApi = (_url, _body, res) => {
    touched++;
    res.writeHead(302, { location: origin + "/other" }).end();
  };
  await assert.rejects(exchange(origin + "/one/acp", { kind: "acp", bearer: ticket.token }));
  await assert.rejects(exchange(origin + "/one/media", { kind: "media", bearer: ticket.token }));
  assert.equal(touched, 1);
  const file = { type: "media", uri: "agent:///artifacts/summary.xlsx" };
  for (const entry of [
    { sessionId: "two", event: "created", artifact: file },
    { sessionId: "one", event: "deleted", artifact: file },
    {
      sessionId: "one",
      event: "updated",
      artifact: { ...file, uri: "agent:///artifacts/../summary.xlsx" },
    },
    { sessionId: "one", event: "created", artifact: file, url: "https://untrusted.example/x" },
  ]) {
    state.onApi = (_url, _body, res) => {
      touched++;
      res.end(JSON.stringify({ code: 0, data: { sessionId: "one", artifacts: [entry] } }));
    };
    await assert.rejects(nativeFile(ticket, signal));
  }
  assert.equal(touched, 5);
  let tries = 0;
  assert.equal(
    await readOnly(async () => {
      if (tries++ === 0) throw new AutoError("quota_exhausted", 429);
      return "ok";
    }),
    "ok",
  );
  assert.equal(tries, 2);
  delete process.env.EVALKIT_WB_TEST_ORIGIN;
  process.env.WORKBUDDY_CLIENT_ID = "offline-validation";
  process.env.WORKBUDDY_ACP_HOSTS = "*.ap-guangzhou.agentos-run.net";
  const host = "https://unit.ap-guangzhou.agentos-run.net";
  assert.doesNotThrow(() => checkedUrl(host + "/acp", "acp"));
  for (const bad of [
    host + ".evil.example/acp",
    host + ":444/acp",
    host.replace("unit", "a.b"),
    "http://localhost:321",
    host + "#id",
  ])
    assert.throws(() => checkedUrl(bad, "acp"));
});
