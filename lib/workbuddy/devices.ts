import { mkdirSync, writeFileSync, renameSync, unlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { digest, storage, transaction, type Project } from "../storage";
import { seal } from "../vault";
export class ToolError extends Error {
  constructor(public status = 409) {
    super("WorkBuddy 请求不可用");
  }
}
export const enabled = () => process.env.EVALKIT_WORKBUDDY !== "off";
function dir(p: Project) {
  return join(p.dir, "workbuddy");
}
function writeProfile(p: Project, id: string, port: number, token: string, bootstrap: boolean) {
  const folder = dir(p);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const data = seal(
    folder,
    Buffer.from("evalkit-workbuddy:1"),
    JSON.stringify({ id, port, token, bootstrap }),
  );
  const path = join(folder, "profile"),
    temp = path + "." + randomUUID();
  writeFileSync(temp, data, { mode: 0o600, flag: "wx" });
  renameSync(temp, path);
}
const deviceCommand = z
  .object({ type: z.enum(["workbuddyPair", "workbuddyProbe", "workbuddyRevoke"]), id: z.uuid() })
  .strict();
export async function deviceAction(p: Project, body: unknown, port: number) {
  const { type, id } = deviceCommand.parse(body);
  if (p.space !== "local" || !Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("需要本机项目和有效端口");
  return transaction(async (db) => {
    const key = [p.id, id];
    if (
      !(
        await db.query(
          "SELECT 1 FROM ek_assets WHERE space=$1 AND kind='connections' AND id=$2 AND value->>'protocol'='workbuddy' AND value->>'dispatch'<>'cloud_acp'",
          key,
        )
      ).rowCount
    )
      throw Error("未找到 WorkBuddy 连接");
    if (type === "workbuddyPair") {
      if (!enabled()) throw Error("连接器已关闭");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["wb:" + p.id]);
      const old = (
        await db.query("SELECT * FROM ek_workbuddy_devices WHERE space=$1 FOR UPDATE", [p.id])
      ).rows[0];
      if (old?.token_hash && old.connection_id !== id)
        throw Error("本地项目只允许一个活跃配对，请先撤销原连接");
      if (
        (
          await db.query(
            "SELECT 1 FROM ek_workbuddy_attempts WHERE space=$1 AND state IN ('awaiting_claim','executing','needs_input','uncertain')",
            [p.id],
          )
        ).rowCount
      )
        throw Error("有在途任务，停止并核对后才可重新配对");
      const token = randomBytes(32).toString("hex");
      await db.query(
        `INSERT INTO ek_workbuddy_devices(space,connection_id,generation,challenge_hash,expires) VALUES($1,$2,1,$3,$4)
    ON CONFLICT(space) DO UPDATE SET connection_id=$2, generation=ek_workbuddy_devices.generation+1,challenge_hash=$3,expires=$4,token_hash=NULL,seen=NULL,last_receipt=NULL`,
        [...key, digest(token), Date.now() + 300000],
      );
      await db.query("DELETE FROM ek_wb_capabilities WHERE space=$1 AND id=$2", key);
      writeProfile(p, id, port, token, true);
    }
    if (type === "workbuddyRevoke") {
      const r = await db.query(
        "UPDATE ek_workbuddy_devices SET challenge_hash=NULL,token_hash=NULL,generation=generation+1,expires=NULL WHERE space=$1 AND connection_id=$2",
        key,
      );
      if (r.rowCount && existsSync(join(dir(p), "profile"))) unlinkSync(join(dir(p), "profile"));
    }
    const d = (
      await db.query("SELECT * FROM ek_workbuddy_devices WHERE space=$1 AND connection_id=$2", key)
    ).rows[0];
    const command = process.execPath;
    const script = join(
      /* turbopackIgnore: true */ process.cwd(),
      "scripts/workbuddy/connector/server.mjs",
    );
    return {
      enabled: enabled(),
      paired: !!d?.token_hash,
      seen: Number(d?.seen) || null,
      lastReceipt: Number(d?.last_receipt) || null,
      expires: Number(d?.expires) || null,
      config: { mcpServers: { evalkit: { command, args: [script, dir(p)] } } },
    };
  });
}
export async function authenticate(
  db: PoolClient,
  p: Project,
  id: string,
  token: string,
  port: number,
  pair: boolean,
) {
  if (!enabled() || p.space !== "local" || !/^[0-9a-f]{64}$/.test(token)) throw new ToolError(403);
  const key = [p.id, id, digest(token), Date.now()];
  if (pair) {
    const access = randomBytes(32).toString("hex");
    const r = await db.query(
      "UPDATE ek_workbuddy_devices SET token_hash=$5,challenge_hash=NULL,expires=NULL,seen=$4 WHERE space=$1 AND connection_id=$2 AND challenge_hash=$3 AND expires>$4",
      [...key, digest(access)],
    );
    if (!r.rowCount) throw new ToolError(403);
    writeProfile(p, id, port, access, false);
    return;
  }
  const r = await db.query(
    "UPDATE ek_workbuddy_devices SET seen=$4 WHERE space=$1 AND connection_id=$2 AND token_hash=$3 RETURNING generation",
    key,
  );
  if (!r.rowCount) throw new ToolError(403);
  return r.rows[0].generation as number;
}
export async function ensureDevice(p: Project, id: string) {
  if (
    !enabled() ||
    p.space !== "local" ||
    !(
      await storage().db.query(
        "SELECT 1 FROM ek_workbuddy_devices WHERE space=$1 AND connection_id=$2 AND token_hash IS NOT NULL",
        [p.id, id],
      )
    ).rowCount
  )
    throw Error("请先完成 WorkBuddy 本机配对");
}
