#!/usr/bin/env node
// Exit 0 only after an explicit, target-bound response from verifyGate.
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const identifier = /^[\w-]{1,100}$/;
const jobStates = [
  "queued",
  "running",
  "pausing",
  "paused",
  "failed",
  "cancelling",
  "cancelled",
  "completed",
];
const outcomes = ["PENDING", "PASS", "WARN", "BLOCK", "INVALID"];
const reasons = /^[A-Z][A-Z_]{0,63}$/;
const isUUID = (x) => typeof x === "string" && uuid.test(x);
const found = {};
class Failure extends Error {}
function requireValue(ok, code = "INVALID_RESPONSE") {
  if (!ok) throw new Failure(code);
}
function parse() {
  const [command, ...args] = process.argv.slice(2);
  const strings = [
    "url",
    "space",
    "policy-id",
    "policy-version",
    "agent-id",
    "expect-version",
    "request-id",
    "check-id",
    "timeout-seconds",
  ];
  const { values: v, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      ...Object.fromEntries(strings.map((s) => [s, { type: "string" }])),
      "confirm-live": { type: "boolean" },
    },
  });
  const cond = (x) => requireValue(x, "INVALID_INPUT");
  cond(new Set(tokens.map((t) => t.name)).size === tokens.length);
  cond(command === "run" || command === "verify");
  const requestId = v["request-id"],
    checkId = v["check-id"];
  if (isUUID(requestId)) found.requestId = requestId;
  if (isUUID(checkId)) found.checkId = checkId;
  cond(
    v.space === "local" &&
      isUUID(v["policy-id"]) &&
      /^[1-9]\d{0,8}$/.test(v["policy-version"] ?? ""),
  );
  cond(
    identifier.test(v["agent-id"] ?? "") &&
      v["expect-version"]?.trim() &&
      v["expect-version"].length <= 100,
  );
  if (command === "run") cond(v["confirm-live"] && isUUID(requestId) && checkId === undefined);
  else
    cond(
      !v["confirm-live"] &&
        ((isUUID(requestId) && checkId === undefined) ||
          (isUUID(checkId) && requestId === undefined)),
    );
  const base = v.url ?? "http://127.0.0.1:3000";
  cond(/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?\/?$/i.test(base));
  const url = new URL("/api/evals?space=local", base);
  const seconds = v["timeout-seconds"] ?? (command === "run" ? "1800" : "15");
  cond(/^[1-9]\d{0,5}$/.test(seconds) && Number(seconds) <= 86400);
  const target = {
    policyId: v["policy-id"],
    policyVersion: Number(v["policy-version"]),
    agentId: v["agent-id"],
    expectedVersion: v["expect-version"],
  };
  return { url, command, target, deadline: Date.now() + 1000 * Number(seconds) };
}
function validate(r, target) {
  requireValue(
    r?.schemaVersion === 1 && r.space === "local" && isUUID(r.requestId) && isUUID(r.checkId),
  );
  for (const [k, v] of Object.entries({ ...target, ...found }))
    requireValue(r[k] === v, "TARGET_MISMATCH");
  requireValue(
    jobStates.includes(r.jobState) &&
      outcomes.includes(r.outcome) &&
      typeof r.canRelease === "boolean",
  );
  requireValue(
    Array.isArray(r.releaseReasons) &&
      r.releaseReasons.every((s) => typeof s === "string" && reasons.test(s)),
  );
  for (const n of [r.blockingRules, r.warningRules, r.affectedTrials])
    requireValue(Number.isSafeInteger(n) && n >= 0);
  requireValue(
    r.expiresAt === null ||
      (typeof r.expiresAt === "string" && Number.isFinite(Date.parse(r.expiresAt))),
  );
  const {
    schemaVersion,
    space,
    checkId,
    requestId,
    jobState,
    outcome,
    canRelease,
    releaseReasons,
    blockingRules,
    warningRules,
    affectedTrials,
    expiresAt,
  } = r;
  if (canRelease) {
    requireValue(
      jobState === "completed" &&
        blockingRules === 0 &&
        releaseReasons.length === 0 &&
        Date.parse(expiresAt) > Date.now(),
    );
    requireValue(
      (outcome === "PASS" && warningRules === 0) || (outcome === "WARN" && warningRules > 0),
    );
  }
  return {
    schemaVersion,
    space,
    checkId,
    requestId,
    ...target,
    jobState,
    outcome,
    canRelease,
    releaseReasons,
    blockingRules,
    warningRules,
    affectedTrials,
    expiresAt,
  };
}
function finish(result, code) {
  process.exitCode = code;
  console.log(JSON.stringify(result));
}
async function main() {
  let opts;
  try {
    opts = parse();
  } catch {
    throw new Failure("INVALID_INPUT");
  }
  const { url, target, command, deadline } = opts;
  const remaining = () => Math.max(0, deadline - Date.now());
  async function post(body) {
    if (!remaining()) throw new Failure("TIMEOUT");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(Math.min(remaining(), 30000)),
        body: JSON.stringify(body),
      });
      requireValue(response.ok, "HTTP_" + response.status);
      requireValue(response.headers.get("content-type")?.includes("application/json"));
      const json = await response.json();
      if (!remaining()) throw new Failure("TIMEOUT");
      return json;
    } catch (e) {
      if (e instanceof Failure) throw e;
      throw new Failure(
        !remaining() ? "TIMEOUT" : e instanceof SyntaxError ? "INVALID_RESPONSE" : "SERVICE_ERROR",
      );
    }
  }
  if (command === "run") {
    const r = await post({
      type: "runGate",
      ...target,
      requestId: found.requestId,
      confirmLive: true,
    });
    requireValue(
      isUUID(r?.checkId) &&
        r.requestId === found.requestId &&
        isUUID(r.jobId) &&
        jobStates.includes(r.jobState) &&
        outcomes.includes(r.outcome) &&
        typeof r.reused === "boolean",
    );
    found.checkId = r.checkId;
    console.error(r.reused ? "复用检查" : "已创建检查", r.checkId);
  }
  let state = "";
  while (true) {
    const result = validate(
      await post({
        type: "verifyGate",
        ...target,
        ...(found.requestId ? { requestId: found.requestId } : { checkId: found.checkId }),
      }),
      target,
    );
    if (result.canRelease) return finish(result, 0);
    const stale = result.releaseReasons.some((s) =>
      ["SUPERSEDED", "EXPIRED", "POLICY_INACTIVE", "INCOMPLETE_JOB"].includes(s),
    );
    if (stale) return finish(result, 2);
    if (result.outcome === "BLOCK" && result.jobState === "completed" && result.blockingRules > 0)
      return finish(result, 1);
    if (result.outcome !== "PENDING") return finish(result, 2);
    if (["failed", "paused"].includes(result.jobState)) {
      console.error("任务暂停或中断，请先核对外部状态，再从队列恢复。");
      return finish(result, 3);
    }
    if (command === "verify") return finish(result, 3);
    if (state !== result.jobState) {
      state = result.jobState;
      console.error("评测任务", state);
    }
    await sleep(Math.min(1000, remaining()));
  }
}
main().catch((e) => {
  const code = e instanceof Failure ? e.message : "SERVICE_ERROR";
  if (code === "INVALID_INPUT")
    console.error("用法见 doc/release-gates.md。请检查目标、请求 ID、本机 URL 和真实调用确认。");
  if (code === "TIMEOUT") console.error("等待超时，未取消后台任务。重试请使用原请求 ID。");
  finish(
    { schemaVersion: 1, ...found, canRelease: false, error: code },
    code === "TIMEOUT" ? 3 : 2,
  );
});
