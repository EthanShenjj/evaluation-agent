import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, existsSync, writeFileSync, rmSync } from "node:fs";

test("CI 只允许身份匹配、未过期的通过和提醒，拒绝异常与超时", async (t) => {
  const checkId = randomUUID(),
    requestId = randomUUID(),
    policyId = randomUUID(),
    agentId = randomUUID(),
    jobId = randomUUID();
  const expected = {
    schemaVersion: 1,
    space: "local",
    checkId,
    requestId,
    policyId,
    policyVersion: 2,
    agentId,
    expectedVersion: "rc1",
    outcome: "PASS",
    jobState: "completed",
    canRelease: true,
    releaseReasons: [],
    blockingRules: 0,
    warningRules: 0,
    affectedTrials: 0,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    debug: "never-print",
  };
  let reply: unknown = expected,
    submit = 0;
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const c of req) data += c;
    const body = JSON.parse(data);
    res.setHeader("content-type", "application/json");
    if (body.type === "runGate") {
      submit++;
      res.end(JSON.stringify({ ...expected, jobId, reused: false }));
      return;
    }
    res.end(typeof reply === "string" ? reply : JSON.stringify(reply));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const root = mkdtempSync(join(tmpdir(), "evalkit-cli-"));
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const url = "http://127.0.0.1:" + address.port;
  async function cli(code: number, mode = "verify", extra: string[] = [], endpoint = url) {
    const child = spawn(process.execPath, [
      "scripts/gate.mjs",
      mode,
      "--url",
      endpoint,
      "--space",
      "local",
      "--policy-id",
      policyId,
      "--policy-version",
      "2",
      "--agent-id",
      agentId,
      "--expect-version",
      "rc1",
      "--request-id",
      requestId,
      ...extra,
    ]);
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    const [exit] = await once(child, "close");
    const marker = join(root, randomUUID());
    if (exit === 0) writeFileSync(marker, "deployed");
    assert.equal(existsSync(marker), code === 0, out);
    assert.equal(exit, code, out);
    assert.equal(JSON.parse(out).canRelease, code === 0);
    assert(!out.includes("never-print"));
  }
  await cli(0, "run", ["--confirm-live"]);
  await cli(0);
  reply = { ...expected, outcome: "WARN", warningRules: 1 };
  await cli(0);
  reply = {
    ...expected,
    outcome: "BLOCK",
    canRelease: false,
    blockingRules: 1,
    releaseReasons: ["UNSAFE_TRIAL"],
  };
  await cli(1);
  reply = {
    ...expected,
    canRelease: false,
    outcome: "PENDING",
    jobState: "running",
    expiresAt: null,
  };
  await cli(3);
  await cli(3, "run", ["--confirm-live", "--timeout-seconds", "1"]);
  for (const patch of [
    { outcome: "INVALID", canRelease: false },
    { schemaVersion: 2 },
    { jobState: undefined },
    { outcome: "UNKNOWN" },
    { agentId: "other" },
    { expiresAt: "2020-01-01" },
    { blockingRules: 1 },
    { canRelease: false, releaseReasons: ["SUPERSEDED"] },
  ]) {
    reply = { ...expected, ...patch };
    await cli(2);
  }
  reply = "never-print";
  await cli(2);
  await cli(2, "run");
  await cli(2, "verify", [], "https://example.com");
  assert.equal(submit, 2);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await cli(2);
});
