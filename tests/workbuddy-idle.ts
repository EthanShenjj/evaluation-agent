// Compare the idle dispatcher with an equally warm process on isolated projects.
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { mockServer, envFor } from "./fixtures/workbuddy/remote";
import { openProject } from "../lib/store";
import { cleanupFixture } from "./cleanup";
import { runAuto } from "../lib/workbuddy/worker";

async function child(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-")),
    mock = await mockServer();
  Object.assign(process.env, envFor(mock.origin), {
    EVAL_DATA_DIR: dir,
    EVALKIT_WB_CLOUD: mode,
    EVALKIT_WB_OAUTH: mode,
  });
  let requests = 0;
  mock.server.on("request", () => requests++);
  try {
    const p = await openProject("local");
    await runAuto(p);
    const start = performance.now(),
      base = process.cpuUsage(),
      rss = process.memoryUsage().rss;
    let cycles = 0;
    while (performance.now() - start < 600000) {
      await wait(2000);
      if (mode === "on" && (await runAuto(p))) throw Error("unexpected job");
      cycles++;
    }
    const end = performance.now(),
      cpu = process.cpuUsage(base);
    console.log(
      JSON.stringify({
        mode,
        cycles,
        requests,
        seconds: (end - start) / 1000,
        cpuPercent: (cpu.user + cpu.system) / (end - start) / 10,
        rssMiB: rss / 1048576,
        finalMiB: process.memoryUsage().rss / 1048576,
      }),
    );
    if (requests) throw Error("unexpected traffic");
  } finally {
    mock.server.close();
    await cleanupFixture(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}
async function main() {
  const flag = process.argv[2];
  if (flag === "on" || flag === "off") return child(flag);
  await Promise.all(
    ["off", "on"].map(async (mode) => {
      const sub = fork(process.argv[1], [mode], { execArgv: ["--import", "tsx"] });
      const [code] = await once(sub, "exit");
      if (code !== 0) process.exitCode = 1;
    }),
  );
}
void main();
