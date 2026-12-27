import { readFileSync, existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { probe, acknowledgeProbe } from "../../lib/workbuddy/probes";
import { diagnostics } from "../../lib/workbuddy/config";
import { AutoError } from "../../lib/workbuddy/official";
import { health, certify } from "../../lib/workbuddy/access";
import { connection } from "../../lib/workbuddy/oauth";
import { project, storage } from "../../lib/storage";
import { online } from "../../lib/workbuddy/desktop";
import { queryApi } from "../../lib/workbuddy/cloud";

async function run() {
  for (const path of [".env.local", ".env"]) if (existsSync(path)) process.loadEnvFile(path);
  const { values: v } = parseArgs({
    options: {
      probe: { type: "string" },
      "allow-billable": { type: "boolean" },
      "ack-stopped": { type: "string" },
      id: { type: "string" },
      attest: { type: "string" },
      status: { type: "boolean" },
      read: { type: "boolean" },
    },
  });
  if (!v.id) {
    if (v.probe || v["ack-stopped"] || v.attest || v.status || v.read)
      throw new AutoError("inactive");
    return diagnostics();
  }
  const p = project("local"),
    c = await connection(p, v.id);
  if ([v.status, v.probe, v.read, v.attest, v["ack-stopped"]].filter(Boolean).length > 1)
    throw Error();
  if (v.probe) {
    if (!v["allow-billable"]) throw new AutoError("disabled");
    return probe(p, c.id, v.probe);
  }
  if (v["ack-stopped"]) return acknowledgeProbe(p, c.id, v["ack-stopped"]);
  if (v.attest) {
    const data = readFileSync(v.attest, "utf8");
    if (data.length > 4096) throw Error();
    await certify(p, v.id, JSON.parse(data));
  }
  const h = await health(p, c);
  if (v.read) {
    if (!h.binding) throw new AutoError("auth_required");
    if (c.dispatch === "desktop_openapi") h.online = await online(p, c);
    else {
      const r = await queryApi(p, h.binding, "/tasks?page=1&size=1");
      if (!r || typeof r !== "object" || !("tasks" in r) || !Array.isArray(r.tasks))
        throw new AutoError("evidence_gap");
    }
    return { ...h, readVerified: true };
  }
  return h;
}
run()
  .then((data) => console.log(JSON.stringify(data, null, 2)))
  .catch((e) => {
    console.error(
      e instanceof AutoError ? e.message : "无法完成核验，请检查本地存储、连接 ID 和证据文件",
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    if (process.argv.includes("--id")) await storage().db.end();
  });
