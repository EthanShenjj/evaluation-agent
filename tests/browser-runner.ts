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
    for (const suite of process.argv.includes("--datasets")
      ? ["datasets"]
      : process.argv.includes("--experiments")
        ? ["experiments"]
        : process.argv.includes("--queue")
          ? ["background"]
          : process.argv.includes("--plans")
            ? ["schedules"]
            : process.argv.includes("--history")
              ? ["history"]
              : process.argv.includes("--calibration")
                ? ["calibration"]
                : [
                    "browser",
                    "online",
                    "datasets",
                    "experiments",
                    "background",
                    "schedules",
                    "history",
                    "calibration",
                  ]) {
      execFileSync(process.env.EVAL_PYTHON || "python3", ["tests/" + suite + ".py", url], {
        stdio: "inherit",
      });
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
