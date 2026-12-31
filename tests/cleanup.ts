import { basename, dirname } from "node:path";
import { tmpdir } from "node:os";
import { storage, transaction, project, bucket } from "../lib/storage";
import { listProjects } from "../lib/projects";

// Restrict teardown to namespaces created in a randomized test directory.
export async function cleanupFixture(dir: string) {
  if (
    dir !== process.env.EVAL_DATA_DIR ||
    dirname(dir) !== tmpdir().replace(/\/$/, "") ||
    !/^evalkit-(live|storage|browser)-[a-zA-Z0-9]{6}$/.test(basename(dir))
  )
    throw Error("测试目录不匹配");
  const { db, s3 } = storage();
  const space = project("local").id;
  if (!/^[a-f0-9]{64}-local$/.test(space)) throw Error("测试项目不匹配");
  try {
    for (const entry of await listProjects()) {
      const scope = project(entry.space).id;
      if (!scope.startsWith(space.slice(0, 65))) throw Error("测试项目范围不匹配");
      await transaction(async (client) => {
        for (const table of ["ek_trials", "ek_runs", "ek_assets", "ek_spaces"])
          await client.query("DELETE FROM " + table + " WHERE space=$1", [scope]);
      });
      // Also collect lab evidence, independent traces and uncommitted test objects.
      for await (const obj of s3.listObjectsV2(bucket, scope + "/", true))
        if (obj.name?.startsWith(scope + "/")) await s3.removeObject(bucket, obj.name);
    }
  } finally {
    await db.end();
  }
}
