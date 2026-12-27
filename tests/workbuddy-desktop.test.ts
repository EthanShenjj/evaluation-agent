import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { unseal } from "../lib/vault";
import { drain } from "../lib/jobs";
import { runAuto } from "../lib/workbuddy/worker";
import { deviceAction } from "../lib/workbuddy/devices";
import { toolCall } from "../lib/workbuddy/attempts";
import { fixture } from "./fixtures/workbuddy/auto";
import { storage } from "../lib/storage";
test("桌面先交卷后收到官方回执、消息与本机配对关联、离线不发、消息混入暂停", async (t) => {
  const { p, id, attest, state, enqueue, report, current } = await fixture(
    t,
    undefined,
    "desktop_openapi",
  );
  await assert.rejects(enqueue(), /配对/);
  await deviceAction(p, { type: "workbuddyPair", id }, 43333);
  const dir = join(p.dir, "workbuddy");
  const send = async (type: string, data = {}) =>
    toolCall(
      p,
      { connectionId: id, version: 1, requestId: randomUUID(), type, ...data },
      JSON.parse(
        unseal(dir, Buffer.from("evalkit-workbuddy:1"), readFileSync(join(dir, "profile"))),
      ).token,
      43333,
    );
  await send("pair");
  await attest();
  let online = true,
    posts = 0,
    incremental = false,
    early = false;
  state.onApi = async (u, body, res) => {
    const answer = (data: object) => res.end(JSON.stringify({ code: 0, data }));
    if (u.pathname.endsWith("/localassistant")) {
      answer({ online });
      return;
    }
    if (body) {
      posts++;
      const ref = /WB-[A-F0-9]{16}/.exec(body)![0];
      assert.doesNotMatch(body, /say OK|expected|fixture-access/);
      if (posts === 1) {
        const { lease } = (await send("claim", { ref })) as { lease: string };
        await send("finish", { ref, lease, answer: "OK" });
        early = (await current()).state === "waiting_external";
      }
      answer({ message_id: "msg-" + posts });
    } else {
      incremental = u.searchParams.get("message_id") === "msg-2";
      answer({
        messages: [{ message_id: "other", role: "user", msg_type: "text", content: ["other"] }],
      });
    }
  };
  async function run() {
    await enqueue();
    await drain(p);
    await runAuto(p);
  }
  await run();
  const r = await report();
  assert.equal(early, true);
  assert.equal(r.trials[0].passed, true);
  assert.equal(r.trials[0].workbuddy?.assisted, false);
  assert.ok(r.workbuddy?.version === 2 && r.workbuddy.completed === 1);
  online = false;
  await run();
  assert.equal((await report()).trials[0].passed, false);
  assert.equal(posts, 1);
  online = true;
  await run();
  assert.equal((await current()).state, "waiting_external");
  await storage().db.query("UPDATE ek_wb_auto_attempts SET due=0 WHERE ref=$1", [
    (await current()).desktop!.ref,
  ]);
  await runAuto(p);
  assert.equal(incremental, true);
  assert.equal((await current()).desktop?.state, "uncertain");
});
