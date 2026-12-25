// Dedicated per-checkout services. No changes to Homebrew services or the default cluster.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

process.umask(0o077);
const base = resolve(".evalkit");
const file = (name) => join(base, name);
const pgBin =
  process.env.EVAL_PG_BIN ||
  (existsSync("/opt/homebrew/opt/postgresql@17/bin/initdb")
    ? "/opt/homebrew/opt/postgresql@17/bin"
    : "");
const pg = (tool, args) => execFileSync(join(pgBin, tool), args, { stdio: "inherit", cwd: base });
const data = file("postgres");
const binary = process.env.EVAL_RUSTFS_BIN || file("bin/rustfs");
const secret = () => randomBytes(24).toString("hex");
mkdirSync(file("bin"), { recursive: true });
if (!existsSync(file("config.json"))) {
  if (existsSync(data) || existsSync(file("objects"))) throw Error("请先恢复 .evalkit/config.json");
  writeFileSync(
    file("config.json"),
    JSON.stringify({
      pgPort: 55439,
      s3Port: 19039,
      password: secret(),
      accessKey: secret().slice(0, 20),
      secretKey: secret(),
    }),
    { flag: "wx", mode: 0o600 },
  );
}
const config = JSON.parse(readFileSync(file("config.json"), "utf8"));
const pidfile = file("rustfs.pid");
function running() {
  if (!existsSync(pidfile)) return;
  const pid = Number(readFileSync(pidfile, "utf8"));
  if (!Number.isSafeInteger(pid) || pid < 2) throw Error("无效的 RustFS PID");
  try {
    const cmd = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    }).trim();
    if (cmd.startsWith(binary + " ") && cmd.endsWith("server ./objects")) return pid;
  } catch (e) {
    if (e.status !== 1) throw e;
  }
}
if (process.argv[2] === "down") {
  const pid = running();
  if (pid) {
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 100 && running(); i++) await sleep(100);
    if (running()) throw Error("RustFS 仍在关闭中，请检查日志");
  }
  if (existsSync(join(data, "postmaster.pid"))) pg("pg_ctl", ["-D", data, "-m", "fast", "stop"]);
  process.exit();
}
if (!existsSync(join(data, "PG_VERSION"))) {
  if (existsSync(file("objects"))) throw Error("缺少 PostgreSQL 数据目录，请先检查备份");
  const pw = file("init-password");
  writeFileSync(pw, config.password + "\n", { mode: 0o600 });
  try {
    pg("initdb", [
      "-D",
      data,
      "-U",
      "evalkit",
      "--auth=scram-sha-256",
      "--pwfile=" + pw,
      "-E",
      "UTF8",
      "--locale=C",
    ]);
  } finally {
    unlinkSync(pw);
  }
}
if (!existsSync(join(data, "postmaster.pid"))) {
  pg("pg_ctl", [
    "-D",
    data,
    "-l",
    file("pg.log"),
    "-o",
    "-p " + config.pgPort + " -h 127.0.0.1 -k ''",
    "start",
  ]);
}
if (!existsSync(binary)) {
  if (process.platform !== "darwin" || process.arch !== "arm64" || process.env.EVAL_RUSTFS_BIN)
    throw Error("请设置 EVAL_RUSTFS_BIN 为已安装的 RustFS 绝对路径");
  const zip = file("bin/rustfs.zip");
  const valid = () =>
    existsSync(zip) &&
    createHash("sha256").update(readFileSync(zip)).digest("hex") ===
      "952482d9a68feab924efd9e42ca6c7eecca3235c53f424a1b97a12c63662efb4";
  if (!valid())
    execFileSync(
      "curl",
      [
        "-fL",
        "--retry",
        "2",
        "-o",
        zip,
        "https://github.com/rustfs/rustfs/releases/download/1.1.0/rustfs-macos-aarch64-v1.1.0.zip",
      ],
      { stdio: "inherit" },
    );
  if (!valid()) throw Error("RustFS 下载校验失败");
  execFileSync("unzip", ["-oj", zip, "rustfs", "-d", file("bin")]);
  chmodSync(binary, 0o700);
}
if (!running()) {
  mkdirSync(file("objects"), { recursive: true });
  const log = openSync(file("rustfs.log"), "a");
  const child = spawn(binary, ["server","./objects"], {
    cwd: base,
    detached: true,
    stdio: ["ignore", log, log],
    env: {
      PATH: process.env.PATH,
      HOME: base,
      RUST_LOG:"info",
      RUSTFS_OBS_LOGGER_LEVEL:"info",
      RUSTFS_ADDRESS: "127.0.0.1:" + config.s3Port,
      RUSTFS_CONSOLE_ENABLE: "false",
      RUSTFS_CONSOLE_ADDRESS: "127.0.0.1:19040",
      RUSTFS_ACCESS_KEY: config.accessKey,
      RUSTFS_SECRET_KEY: config.secretKey,
      RUSTFS_OBS_LOG_DIRECTORY: file("logs"),
    },
  });
  closeSync(log);
  child.unref();
  writeFileSync(pidfile, String(child.pid));
}
for (let i = 0; i < 150; i++) {
  await sleep(200);
  const res = await fetch("http://127.0.0.1:" + config.s3Port + "/", {
    signal: AbortSignal.timeout(1000),
  }).catch(() => null);
  if (res && [200, 403].includes(res.status) && running()) {
    console.log("PostgreSQL 127.0.0.1:" + config.pgPort + " · RustFS 127.0.0.1:" + config.s3Port);
    process.exit();
  }
}
throw Error("RustFS 未就绪，请检查 .evalkit/rustfs.log");
