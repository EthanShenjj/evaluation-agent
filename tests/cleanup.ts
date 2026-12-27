import { basename, dirname } from "node:path";
import { tmpdir } from "node:os";
import { storage, transaction, project } from "../lib/storage";

// Restrict teardown to namespaces created in a randomized test directory.
export async function cleanupFixture(dir: string) {
  if (
    dir !== process.env.EVAL_DATA_DIR ||
    dirname(dir) !== tmpdir().replace(/\/$/, "") ||
    !/^evalkit-(live|storage|browser|trajectory)-[a-zA-Z0-9]{6}$/.test(basename(dir))
  )
    throw Error("测试目录不匹配");
  const { db, s3 } = storage();
  const space = project("local").id;
  if (!/^[a-f0-9]{64}-local$/.test(space)) throw Error("测试项目不匹配");
  try {
    for (const scope of [space, project("demo").id]) {
      const keys = await transaction(async (client) => {
        const { rows } = await client.query(
          "SELECT object_key,archive_key FROM ek_runs WHERE space=$1",
          [scope],
        );
        for (const table of [
          "ek_issues",
          "ek_gate_checks",
          "ek_gate_versions",
          "ek_gate_policies",
          "ek_calibration_items",
          "ek_calibrations",
          "ek_trials",
          "ek_runs",
          "ek_assets",
          "ek_spaces",
        ])
          await client.query("DELETE FROM " + table + " WHERE space=$1", [scope]);
        return rows.flatMap((r) => [r.object_key, r.archive_key].filter(Boolean) as string[]);
      });
      for (const key of keys)
        if (key.startsWith(scope + "/")) await s3.removeObject("evalkit-traces", key);
    }
  } finally {
    await db.end();
  }
}
