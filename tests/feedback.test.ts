import { sanitizeText } from "../lib/issue-redaction";
import { sanitize } from "../lib/trace-store";
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./fixtures/quality-project";
import { draftPolicy, qualityTrace } from "./fixtures/quality-traces";
import { currentFeedback, ingestFeedback, processFeedback } from "../lib/feedback";
import { traceKey } from "../lib/trace-store";
import { storage } from "../lib/storage";
import { hour } from "../lib/quality";

test("反馈先到、专用密钥、幂等、更正、回执成熟和跨项目隔离", async () => {
  const { p, send, get, activate, ingest, tick, close } = await setup();
  try {
    const { id } = await activate({
      ...draftPolicy,
      rate: 0,
      outcomeKey: "draft",
      outcomeSource: "crm",
    });
    const traceId = qualityTrace(1).traceId;
    const { token } = await send("manageFeedbackKey", {
      action: "create",
      source: "crm",
      types: ["rating", "outcome"],
    });
    assert.equal(sanitizeText("feedback " + token), "feedback [凭据]");
    assert.equal(sanitize(token), "[REDACTED]");
    const data = { traceId, eventId: "a", type: "rating", value: "down", occurredAt: Date.now() };
    const post = async (extra: object = {}, key = token) =>
      (
        await ingestFeedback(
          new Request("http://localhost/api/v1/feedback", {
            method: "POST",
            body: JSON.stringify({ ...data, ...extra }),
            headers: { "content-type": "application/json", authorization: "Bearer " + key },
          }),
        )
      ).status;
    assert.equal(
      await post({}, ((await traceKey(p.id, { action: "create" })) as { token: string }).token),
      401,
    );
    assert.equal(await post({ raw: "private" }), 400);
    assert.deepEqual(await Promise.all([post(), post()]), [202, 202]);
    assert.equal(await post({ value: "up" }), 409);
    await processFeedback(p);
    await ingest(1);
    await tick();
    await processFeedback(p, Date.now() + 40000);
    const metrics = async () => (await get("qualityOverview", { id })).metrics;
    const m = await metrics();
    assert.deepEqual([m.down, m.random, m.selected, m.ratings], [1, 0, 1, 1]);
    assert.equal(
      await post({
        eventId: "b",
        action: "replace",
        replacesEventId: "a",
        value: "up",
        occurredAt: Date.now() + 5,
      }),
      202,
    );
    assert.equal(
      await post({ eventId: "c", type: "outcome", outcomeKey: "draft", value: "achieved" }),
      202,
    );
    await processFeedback(p);
    assert.equal((await metrics()).down, 0);
    assert.equal((await metrics()).outcomes, 0);
    await storage().db.query("UPDATE ek_quality_samples SET at=at-$2 WHERE space=$1", [
      p.id,
      25 * hour,
    ]);
    assert.equal((await get("qualityOverview", { id, days: "7" })).metrics.achieved, 1);
    assert.equal((await get("qualityResult", { traceId })).events.length, 3);
    await send("manageFeedbackKey", { action: "revoke", source: "crm", suffix: token.slice(-8) });
    assert.equal(await post(), 401);
  } finally {
    await close();
  }
});

test("更正先到且时间相同，按指向关系决定最终评价", () => {
  const base = {
    source: "crm",
    status: "linked",
    received: "100",
    body: {
      type: "rating" as const,
      action: "record" as const,
      value: "down" as const,
      eventId: "z",
      occurredAt: 100,
      traceId: "a".repeat(32),
    },
  };
  const correction = {
    ...base,
    body: {
      ...base.body,
      action: "replace" as const,
      eventId: "a",
      replacesEventId: "z",
      value: "up" as const,
    },
  };
  const retraction = {
    ...base,
    body: {
      ...base.body,
      action: "retract" as const,
      eventId: "b",
      replacesEventId: "a",
      value: undefined,
    },
  };
  assert.deepEqual(currentFeedback([correction, base]), { rating: "up" });
  assert.deepEqual(currentFeedback([correction]), {});
  assert.deepEqual(currentFeedback([retraction, base, correction]), {});
});
