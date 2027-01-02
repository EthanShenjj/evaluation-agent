import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

// Keep the normal cluster entirely outside the reach of integration tests.
const root = mkdtempSync(join(tmpdir(), "evalkit-isolated-"));
const base = join(root, ".evalkit");
mkdirSync(base, { mode: 0o700 });
const token = () => randomBytes(24).toString("hex");
writeFileSync(
  join(base, "config.json"),
  JSON.stringify({
    pgPort: 56478,
    s3Port: 19173,
    password: token(),
    secretKey: token(),
    accessKey: token().slice(0, 20),
  }),
  { mode: 0o600 },
);
const env = {
  ...process.env,
  EVAL_RUSTFS_BIN: resolve(".evalkit/bin/rustfs"),
  EVALKIT_TEST_STORAGE: base,
  EVAL_DATA_DIR: join(root, ".data"),
};
const start = resolve("scripts/local.mjs");
const run = (script, args = [], cwd = process.cwd()) =>
  execFileSync(script, args, { cwd, env, stdio: "inherit" });
const modes = process.argv.slice(2);
try {
  run(process.execPath, [start], root);
  run("./node_modules/.bin/tsx", ["scripts/storage.ts", "start"]);
  run("./node_modules/.bin/tsx", ["scripts/storage.ts", "verify"]);
  if (!modes.length || modes.includes("unit")) run("npm", ["test"]);
  if (modes.includes("scheduler")) run("./node_modules/.bin/tsx", ["tests/scheduler.ts"]);
  if (modes.includes("browser"))
    run("npm", ["run", "test:browser", "--", ...modes.filter((t) => t.startsWith("--"))]);
} finally {
  run(process.execPath, [start, "down"], root);
  rmSync(root, { recursive: true, force: true });
}
