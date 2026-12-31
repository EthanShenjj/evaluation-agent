import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { cleanupFixture } from "./cleanup";

async function testBrowser() {
  const root = mkdtempSync(join(tmpdir(), "evalkit-browser-"));
  process.env.EVAL_DATA_DIR = root;
  const port = "43176";
  const url = "http://127.0.0.1:" + port;
  const server = spawn(
    process.execPath,
    ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", port],
    {
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  try {
    // Only run write tests against our own isolated server.
    let ready = false;
    server.stdout.on("data", (chunk) => {
      if (chunk.toString().includes("Ready in")) ready = true;
      process.stdout.write(chunk);
    });
    for (let i = 0; i < 100 && !ready && server.exitCode === null; i++) await sleep(150);
    if (!ready || server.exitCode !== null) throw Error("浏览器测试服务没有启动");
    const suites = {
      browser: "browser",
      online: "online",
      datasets: "datasets",
      experiments: "experiments",
      queue: "background",
      plans: "schedules",
      history: "history",
      tracing: "tracing",
      lab: "lab_runner",
      labui: "lab_ui",
      workbuddy: "workbuddy_ui",
      sessions: "workbuddy_sessions_ui",
    };
    const selected = process.argv.includes("--ae-readonly")
      ? [["probe", "ae_readonly"]]
      : process.argv.includes("--manual-trial")
        ? [["trial", "manual_trial"]]
        : Object.entries(suites).filter(([flag]) => process.argv.includes("--" + flag));
    for (const suite of selected.length
      ? selected.map(([, name]) => name)
      : Object.values(suites)) {
      execFileSync("python3", ["tests/" + suite + ".py", url], { stdio: "inherit" });
    }
  } finally {
    if (server.exitCode === null) {
      const exit = once(server, "exit");
      server.kill("SIGTERM");
      await exit;
    }
    await cleanupFixture(root);
    rmSync(root, { recursive: true, force: true });
  }
}
testBrowser().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
