// Run with dispatch paused. Do not copy the live postgres/ or objects/ directories.
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile, cp, access } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { bucket, storage, digest } from "../lib/storage";

async function main() {
  process.umask(0o077);
  const dir = join(".evalkit", "backups", new Date().toISOString().replaceAll(":", "-"));
  const cfg = JSON.parse(await readFile(".evalkit/config.json", "utf8"));
  const { db, s3 } = storage();
  try {
    const work = await db.query(
      "select count(*) from ek_jobs WHERE state IN ('running','pausing','cancelling')",
    );
    if (Number(work.rows[0].count)) throw Error("请先暂停在途任务");
    await mkdir(join(dir, "blobs"), { recursive: true, mode: 0o700 });
    const file = join(dir, "postgres.dump");
    const bin =
      process.env.EVAL_PG_BIN ||
      (existsSync("/opt/homebrew/opt/postgresql@17/bin/pg_dump")
        ? "/opt/homebrew/opt/postgresql@17/bin"
        : "");
    execFileSync(
      join(bin, "pg_dump"),
      ["-h", "127.0.0.1", "-p", String(cfg.pgPort), "-U", "evalkit", "-Fc", "-f", file, "postgres"],
      { env: { ...process.env, PGPASSWORD: cfg.password } },
    );
    execFileSync(join(bin, "pg_restore"), ["--list", file], { stdio: "ignore" });
    const manifest = [];
    for await (const o of s3.listObjectsV2(bucket, "", true)) {
      const name = o.name as string;
      if (!name) continue;
      const path = join(dir, "blobs", digest(name));
      await pipeline(await s3.getObject(bucket, name), createWriteStream(path, { flags: "wx" }));
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const block of createReadStream(path)) {
        bytes += block.length;
        hash.update(block);
      }
      if (bytes !== o.size) throw Error("对象备份大小不匹配");
      manifest.push({ name, key: digest(name), sha: hash.digest("hex"), bytes });
    }
    const root = process.env.EVAL_DATA_DIR || ".data";
    await access(root);
    await cp(root, join(dir, "data"), { recursive: true });
    await writeFile(join(dir, "objects.json"), JSON.stringify(manifest));
    console.log("Backup complete", dir, manifest.length, "objects");
  } finally {
    await db.end();
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
