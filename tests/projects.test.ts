import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupFixture } from "./cleanup";
import { GET, POST, PATCH } from "../app/api/projects/route";
import { activeProjects, openProject, listProjects } from "../lib/projects";
import { load, mutate } from "../lib/store";
import { archive, usage } from "../lib/archive";
import { traceRequest } from "../lib/trace-http";
import { defaults, dayMs } from "../lib/retention";
import { storage } from "../lib/storage";
import type { Workspace } from "../lib/engine";

const host = "127.0.0.1:3000";
function request(path: string, method = "GET", data?: unknown, origin = "http://" + host) {
  return new Request("http://" + host + path, {
    method,
    headers: { host, origin, "content-type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
}
async function create(name: string) {
  const response = await POST(request("/api/projects", "POST", { name }));
  assert.equal(response.status, 201);
  return (await response.json()).project.space as string;
}
const root = {
  traceId: "1c".repeat(16), spanId: "01".repeat(8), name: "query", kind: "agent",
  startTime: 100, endTime: 250, status: "ok",
  input: { password: "fixture-only", email: "sample@example.test" },
};
const failed = { ...root, traceId:"2d".repeat(16), status:"error" };
const child = { ...root, spanId:"02".repeat(8), parentSpanId:root.spanId, name:"read", kind:"tool" };
const send = (space: string | undefined, spans: unknown[]) =>
  traceRequest(request("/api/traces" + (space === undefined ? "" : "?space=" + space), "POST", { spans }));
const detail = (space: string, id = root.traceId) =>
  traceRequest(request("/api/traces?space=" + space + "&id=" + id));

test("自建项目隔离、动态发现、独立轨迹归档与迟到节点", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-storage-"));
  const other = mkdtempSync(join(tmpdir(), "evalkit-storage-"));
  process.env.EVAL_DATA_DIR = dir;
  t.after(async () => {
    process.env.EVAL_DATA_DIR = dir;
    try {
      await cleanupFixture(dir);
    } finally {
      delete process.env.EVAL_DATA_DIR;
      for (const rootDir of [dir,other]) rmSync(rootDir, { recursive: true, force: true });
    }
  });
  assert.equal((await GET(request("/api/projects", "GET", undefined, "https://example.org"))).status, 403);
  assert.equal((await listProjects()).length, 2);
  assert.deepEqual(await activeProjects(), []);
  const a = await create("项目 A"), b = await create("项目 B");
  assert.notEqual(a,b);
  assert.equal((await POST(request("/api/projects", "POST", { name:" 项目 a " }))).status, 400);
  assert.equal((await PATCH(request("/api/projects","PATCH",{space:a,name:"新名字"}))).status, 200);
  assert.equal((await PATCH(request("/api/projects","PATCH",{space:"local",name:"错误"}))).status,400);
  assert.deepEqual((await activeProjects()).map((p) => p.space), [a,b]);
  assert.deepEqual((await listProjects()).slice(-2), [{space:a,name:"新名字"},{space:b,name:"项目 B"}]);
  const p = await openProject(a);
  process.env.EVAL_DATA_DIR = other;
  assert.equal((await listProjects()).length,2);
  assert.deepEqual(await activeProjects(),[]);
  await assert.rejects(openProject(a), /项目不存在/);
  process.env.EVAL_DATA_DIR = dir;
  const r = await mutate(a, { type:"dataset", data:{
    name:"独立用例",cases:[{id:"c",input:"query",expected:{ok:true}}],
  }});
  assert("state" in r && r.state?.datasets.length === 1);
  assert.equal(((await load(b)) as Workspace).datasets.length, 0);
  assert.equal((await send("",[root])).status,400);
  assert.equal((await send("local&space=demo",[root])).status,400);
  assert.equal((await send("p-" + randomUUID(),[root])).status,400);
  assert.equal((await send(undefined,[root])).status,200);
  assert.equal((await detail("local")).status,200);
  assert.equal((await detail(a)).status,404);
  assert.equal((await send(a,[root,failed])).status,200);
  assert.equal((await detail(b)).status,404);
  const receipt = await (await detail(a)).json();
  assert(!JSON.stringify(receipt).includes("fixture-only"));
  assert(!JSON.stringify(receipt).includes("sample@example.test"));
  assert.notEqual(receipt.spans[0].input.email, (await (await detail("local")).json()).spans[0].input.email);
  const now = Date.now();
  await storage().db.query("UPDATE ek_traces SET updated=$2 WHERE space=$1", [p.id,new Date(now - 30*dayMs)]);
  assert.equal((await archive(p.id,true,now + 500*dayMs))?.inbox,0);
  await mutate(a, { type:"policy", data:{ ...defaults, inbox:true } });
  assert.equal((await usage(p.id,now-1)).inbox.due,0);
  assert.equal((await usage(p.id,now)).inbox.due,1);
  assert.equal((await archive(p.id,false,now))?.inbox,1);
  assert.deepEqual(await (await detail(a)).json(),receipt);
  assert.equal((await (await send(a,[root])).json()).duplicates,1);
  assert.equal((await send(a,[{...root,name:"other"}])).status,400);
  const cold = await usage(p.id,now);
  assert(cold.inbox.database>0 && cold.inbox.cold>0);
  assert.equal(cold.inbox.total,2);
  assert.equal(cold.inbox.archived,1);
  assert.equal(cold.cold,cold.inbox.cold);
  assert.equal((await (await send(a,[child])).json()).accepted,1);
  assert.equal((await (await detail(a)).json()).spans.length,2);
  assert.equal((await usage(p.id,now)).inbox.archived,0);
  assert.equal((await archive(p.id,true,now))?.inbox,0);
  assert.equal((await usage(p.id,now)).pending,0);
  assert.equal((await archive(p.id,true,now + 150*dayMs))?.inbox,2);
  assert.equal((await usage(p.id,now)).inbox.archived,2);
  assert.equal((await (await detail(a,failed.traceId)).json()).spans[0].status,"error");
  assert.equal((await usage((await openProject(b)).id)).policy.inbox,false);
});
