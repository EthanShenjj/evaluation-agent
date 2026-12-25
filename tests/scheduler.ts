// Run after a production build. Seed an overdue experiment before starting Next.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
import { sampleRuns } from "../lib/examples";
import { compact, type Run } from "../lib/engine";
import { dayMs } from "../lib/retention";
import { initialize, project, readRun, readTrial } from "../lib/storage";
import { usage } from "../lib/archive";
import { cleanupFixture } from "./cleanup";

async function test() {
  const root = mkdtempSync(join(tmpdir(), "evalkit-storage-"));
  process.env.EVAL_DATA_DIR = root;
  const p = project("local");
  const run: Run = JSON.parse(JSON.stringify(sampleRuns(new Date(Date.now() - 400 * dayMs))[0]));
  await initialize(p, {
    state: {
      datasets: [run.dataset],
      agents: [run.agent],
      connections: [],
      rubrics: [],
      runs: [compact(run)],
    },
    hash: "scheduler",
    read: () => run,
  });
  const server = spawn(
    process.execPath,
    ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", "49176"],
    { stdio: "inherit" },
  );
  try {
    for (let i = 0; i < 80 && server.exitCode === null; i++) {
      await wait(200);
      const info = await usage(p.id);
      if (!info.history.length) continue;
      assert.equal(info.history[0].manual, false);
      assert.equal(info.history[0].failed, 0);
      assert.equal(info.archived, run.trials.length);
      assert.equal(info.hot, 0);
      assert.ok(info.cold > 0);
      assert.deepEqual(await readRun(p.id, run.id, false), run);
      assert.deepEqual(await readTrial(p.id, run.id, 0), run.trials[0]);
      console.log("自动归档通过", info.history[0]);
      return;
    }
    throw Error("服务启动后未执行自动归档");
  } finally {
    if (server.exitCode === null) {
      const done = once(server, "exit");
      server.kill("SIGTERM");
      await done;
    }
    await cleanupFixture(root);
    rmSync(root, { recursive: true, force: true });
  }
}
test().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
