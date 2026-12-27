// Run a timed control and a real transport with no client input. No profile or account needed.
import { Readable } from "node:stream";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { cpus, loadavg } from "node:os";
import { createInterface } from "node:readline";

const seconds = Number(process.argv[2] ?? 600);
if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600)
  throw Error("请输入 1–3600 秒的采样时长");
if (!process.send) {
  const samples = [];
  for (const mode of ["control", "stdio"]) {
    const child = fork(fileURLToPath(import.meta.url), [String(seconds), mode]);
    child.on("message", (sample) => samples.push(sample));
    const [code] = await once(child, "exit");
    if (code || code === null) throw Error("采样进程中断");
  }
  if (samples.length !== 2) throw Error("缺少样本");
  const extraPercent = samples[1].corePercent - samples[0].corePercent;
  console.log(
    JSON.stringify(
      { cpu: cpus()[0]?.model, node: process.version, load: loadavg(), samples, extraPercent },
      null,
      2,
    ),
  );
  if (samples.some((s) => s.network) || extraPercent >= 1) process.exitCode = 1;
} else {
  const mode = process.argv[3];
  const stream = new Readable({ read() {} });
  Object.defineProperty(process, "stdin", { value: stream });
  let network = 0;
  globalThis.fetch = () => {
    network++;
    throw Error("空闲状态不应发出请求");
  };
  const started = performance.now(),
    cpu = process.cpuUsage(),
    rss = process.memoryUsage.rss();
  setTimeout(() => stream.push(null), seconds * 1000);
  if (mode === "stdio") await import("./connector/server.mjs");
  else for await (const line of createInterface({ input: stream })) void line;
  const elapsedMs = performance.now() - started,
    usage = process.cpuUsage(cpu);
  const cpuMs = (usage.user + usage.system) / 1000;
  process.send({
    mode,
    elapsedMs,
    cpuMs,
    corePercent: (100 * cpuMs) / elapsedMs,
    rssDelta: process.memoryUsage.rss() - rss,
    network,
  });
}
