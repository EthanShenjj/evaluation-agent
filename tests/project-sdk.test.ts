import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { Client } from "../sdk/typescript/index";
import { project, projectKey } from "../lib/storage";
import { policySchema } from "../lib/retention";
import { spaceSchema } from "../lib/projects";

test("SDK 与服务端只接受内置项目和稳定项目标识，显式空值不可回退", () => {
  const custom = "p-" + randomUUID();
  const endpoint = "http://127.0.0.1:3000";
  const invalid = ["", "LOCAL", "../local", "demo&space=local", "p-invalid", custom + "/../local"];
  for (const space of ["demo", "local", custom]) {
    assert(projectKey.test(space));
    assert.equal(project(space).space, space);
    assert.doesNotThrow(() => new Client({ space, endpoint }));
  }
  for (const space of invalid) {
    assert(!spaceSchema.safeParse(space).success);
    assert.throws(() => project(space));
    assert.throws(() => new Client({ space, endpoint }));
  }
  const result = execFileSync("python3", ["-B", "-c", `
import json, os, sys
sys.path.insert(0,"sdk/python")
from evalkit import Client
from evalkit.__main__ import main
custom,invalid=json.loads(sys.argv[1])
os.environ.pop("EVALKIT_SPACE", None)
assert Client().space=="local"
os.environ["EVALKIT_SPACE"]=custom
assert Client().space==custom
assert Client(space="demo").space=="demo"
for space in invalid:
    try:
        Client(space=space)
    except ValueError:
        continue
    raise AssertionError(space)
sys.argv=["evalkit","--space",custom,"upload"]
assert main() == 0
`, JSON.stringify([custom, invalid])], {
    input: "", env: { ...process.env, EVALKIT_URL: endpoint }, encoding: "utf8",
  });
  assert.doesNotMatch(result, /invalid/i);
});

test("旧保留策略默认不移动独立采集轨迹", () => {
  const old = { success:30, failure:180, scores:365, logs:7, media:30, enabled:true };
  assert.deepEqual(policySchema.parse(old), { ...old, inbox:false });
  assert(!policySchema.safeParse({ ...old, inbox: "true" }).success);
});
