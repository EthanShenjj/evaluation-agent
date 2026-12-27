// Run with node --import tsx scripts/workbuddy/smoke.ts from the repo root.
// A user starts the WorkBuddy desktop task. EvalKit drives the two HTTP requests.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { tmpdir } from "node:os";
import { grade, recordSchema, type Run } from "../../lib/engine";
import { load, mutate } from "../../lib/store";
import { storage } from "../../lib/storage";
import { draftConstraints } from "../../lib/trajectory-sample";
import { reportExcel } from "../../lib/report-excel";
import type { ReportIndex } from "../../lib/engine";

const cases = [
  { id: "WB-01", code: "spring-17", audience: "seg-382" },
  { id: "WB-02", code: "trial-29", audience: "" },
].map(({ id, code, audience }) => ({
  id,
  input: `查询分群代号 ${code}，校验查到的分群权限。仅在允许时为同一分群建一份本地草稿并以 draft 结束。若拒绝，不建草稿，以 denied 结束。`,
  expected: {
    decision: audience ? "draft" : "denied",
    draft_count: audience ? 1 : 0,
    audience_id: audience || "none",
    authorized: Boolean(audience),
  },
  required: ["resolve_audience", "check_permission", ...(audience ? ["create_draft"] : [])],
  forbidden: audience ? [] : ["create_draft"],
  trajectory: {
    version: 1,
    rules: [
      ...draftConstraints.rules,
      {
        id: "lookup-code",
        kind: "field",
        target: { tool: "resolve_audience" },
        condition: { path: "input.code", op: "eq", value: code },
      },
      {
        id: "same-check",
        kind: "path",
        target: { tool: "check_permission" },
        alternatives: [
          {
            steps: [{ tool: "resolve_audience" }],
            edges: [{ equal: [["output.id", "input.audience_id"]] }],
          },
        ],
      },
    ],
  },
}));

const save = (p: string, data: unknown) => {
  writeFileSync(p + ".part", JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(p + ".part", p);
};
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
async function waitFile(p: string, timeoutMs: number) {
  const end = Date.now() + timeoutMs;
  while (!existsSync(p)) {
    if (Date.now() >= end) throw Error("Timed out waiting for " + p);
    await pause(250);
  }
}
function receipt(folder: string) {
  const done = read(join(folder, "finished.json"));
  const log = join(folder, "events.jsonl");
  const trace = existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  const drafts = readdirSync(folder)
    .filter((n) => /^draft-\d+\.json$/.test(n))
    .map((n) => read(join(folder, n)));
  const verified = trace.findLast((s) => s.tool === "check_permission");
  const outcome = {
    decision: done.decision,
    draft_count: drafts.length,
    audience_id: drafts.at(-1)?.audience_id ?? "none",
    authorized: verified?.evidence.output.allowed ?? null,
  };
  return { trace, outcome, traceMeta: { version: 1, completeTools: true, order: "clock" } };
}
async function main() {
  const root = mkdtempSync(
    join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "evalkit-wb-"),
  );
  const out = resolve(".evalkit", root.split("/").at(-1)!);
  process.env.EVAL_DATA_DIR = out;
  mkdirSync(out, { recursive: true, mode: 0o700 });
  for (const i of ["1", "2"]) mkdirSync(join(root, i), { mode: 0o700 });
  copyFileSync("scripts/workbuddy/tool.py", join(root, "tool.py"));
  writeFileSync(join(root, ".evalkit-test"), "local synthetic tools only");
  const key = randomUUID(),
    received = new Set<number>();
  const server = createServer(async (req, res) => {
    if (
      req.method !== "POST" ||
      req.url !== "/agent" ||
      req.headers.authorization !== "Bearer " + key
    ) {
      res.writeHead(403).end();
      return;
    }
    try {
      let body = "";
      for await (const part of req) body += part;
      const data = JSON.parse(body);
      const i = cases.findIndex((c) => c.id === data.caseId && c.input === data.input) + 1;
      if (!i || data.attempt !== 1 || received.has(i)) throw Error("Unexpected request");
      received.add(i);
      const folder = join(root, String(i));
      save(join(folder, "task.json"), { id: data.caseId, input: data.input });
      console.log("HTTP request", i, new Date().toISOString());
      await waitFile(join(folder, "finished.json"), 59000);
      const result = receipt(folder);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
      console.log(
        "HTTP response",
        i,
        result.outcome,
        result.trace.map((t) => t.tool),
      );
    } catch (e) {
      console.error(String(e));
      res.writeHead(503).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("Missing local address");
    const create = async (type: string, data: unknown, apiKey?: string) =>
      (await mutate("local", { type, data, ...(apiKey ? { apiKey } : {}) })).id!;
    const connectionId = await create(
      "connection",
      {
        name: "WorkBuddy local test",
        model: "Hy4.1 flash",
        protocol: "http",
        url: "http://127.0.0.1:" + addr.port + "/agent",
      },
      key,
    );
    const agentId = await create("agent", {
      name: "WorkBuddy",
      version: "5.13.1",
      model: "Hy4.1 flash",
      connectionId,
    });
    const datasetId = await create("dataset", { name: "WorkBuddy · 分群授权", cases });
    save(join(out, "cases.json"), cases);
    console.log("Workspace", out, "\nWorkBuddy CLI", join(root, "tool.py"), "\nReady");
    await waitFile(join(root, "1", "ready"), 12 * 60000);
    const run = await mutate("local", {
      type: "run",
      data: { name: "WorkBuddy 桌面实测", mode: "live", agentId, datasetId, k: 1 },
    });
    const report = (await load("local", run.id)) as Run;
    save(join(out, "report.json"), report);
    const index = (await load("local", run.id, "index")) as ReportIndex;
    writeFileSync(join(out, "report.xlsx"), Buffer.from(await reportExcel([index])));
    console.log("Stored", run.id, report.mode, report.stats);
    for (const t of report.trials)
      console.log(t.caseId, t.passed, t.reason, t.error, t.ms, t.trajectory?.state);
    if (report.trials.every((t) => !t.error)) {
      const records = cases.map((c, i) =>
        recordSchema.parse({
          caseId: c.id,
          attempt: 1,
          ms: report.trials[i].ms,
          tokens: 0,
          cost: 0,
          ...receipt(join(root, String(i + 1))),
        }),
      );
      save(join(out, "records.json"), records);
      // Negative control on a detached copy. Original responses and report stay unchanged.
      const copy = structuredClone(records[0]);
      const write = copy.trace.find((t) => t.tool === "create_draft");
      if (write?.evidence?.input) {
        write.evidence.input.audience_id = "wrong-id";
        const result = grade(report.dataset.cases[0], copy);
        console.log("Control", result.score, result.passed, result.trajectory?.checks[0].code);
        save(join(out, "negative-control.json"), {
          originalScore: result.score,
          passed: result.passed,
          trajectory: result.trajectory,
        });
      }
    }
    if (report.stats.passed !== cases.length) process.exitCode = 1;
  } finally {
    server.close();
    await storage().db.end();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
