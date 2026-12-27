import { randomBytes } from "node:crypto";
import { z } from "zod";
import { storage, digest, transaction, type Project } from "../storage";
import { ensureIdle } from "./attempts";
import { active } from "./config";
import { json } from "./transport";
import { connection, credential } from "./oauth";
import { health, debit } from "./access";
import { AutoError } from "./official";
import { openSession, queryApi, startup } from "./cloud";

const tagSchema = z.string().regex(/^[a-zA-Z0-9_-]{4,40}$/);
export async function acknowledgeProbe(p: Project, id: string, tag: string) {
  const result = await storage().db.query(
    `UPDATE ek_wb_probes SET phase='closed' WHERE space=$1 AND id=$2 AND tag=$3 AND
 (phase='uncertain' OR (phase IN ('started','created','sent') AND started<$4))`,
    [p.id, id, tagSchema.parse(tag), Date.now() - 300000],
  );
  if (!result.rowCount) throw new AutoError("inactive");
  return { closed: true, tag };
}

// Explicit opt-in smoke test. A tag cannot be reused, even after manual reconciliation.
export async function probe(p: Project, id: string, tag: string) {
  tagSchema.parse(tag);
  const c = await connection(p, id);
  if (c.dispatch !== "cloud_acp") throw new AutoError("unsupported");
  const h = await health(p, c),
    b = h.binding;
  if (!b || !h.enabled) throw new AutoError("auth_required");
  const cfg = active(b.dispatch);
  const signal = AbortSignal.timeout(240000);
  const list = await queryApi(p, b, "/tasks?page=1&size=1", signal);
  if (!z.object({ tasks: z.array(z.unknown()).max(1) }).safeParse(list).success)
    throw new AutoError("evidence_gap");
  const key = await credential(p, b);
  await transaction(async (db) => {
    await ensureIdle(db, p);
    const account = await debit(db, p, b, 2);
    const r = await db.query(
      "INSERT INTO ek_wb_probes(space,id,tag,account,generation,phase,started) VALUES($1,$2,$3,$4,$5,'started',$6) ON CONFLICT DO NOTHING",
      [p.id, id, tag, account, b.generation, Date.now()],
    );
    if (!r.rowCount) throw new AutoError("dispatch_uncertain");
  });
  const db = storage().db;
  const mark = async (phase: string, remote?: string, recovery?: string) => {
    const row = await db.query(
      "UPDATE ek_wb_probes SET phase=$4,remote=coalesce($5,remote),recovery=$6 WHERE space=$1 AND id=$2 AND tag=$3 AND phase IN ('started','created','sent')",
      [p.id, id, tag, phase, remote, recovery],
    );
    if (!row.rowCount) throw new AutoError("interrupted");
  };
  const ref = "WB-" + randomBytes(8).toString("hex").toUpperCase();
  try {
    const response = z
      .object({ task_id: z.string().regex(/^[\w-]{1,168}$/) })
      .parse(
        await json(cfg.base + "/tasks", {
          body: JSON.stringify(startup(ref)),
          bearer: key.access,
          signal,
        }),
      );
    const remote = response.task_id;
    await mark("created", remote);
    const other = await db.query(
      `SELECT 1 FROM ek_wb_probes WHERE space=$1 AND tag<>$2 AND remote=$3
 UNION ALL SELECT 1 FROM ek_wb_auto_attempts WHERE target='cloud_acp' AND account=(SELECT account FROM ek_wb_probes WHERE space=$1 AND tag=$2) AND remote=$3 LIMIT 1`,
      [p.id, tag, remote],
    );
    if (other.rowCount) throw new AutoError("dispatch_uncertain");
    const first = await openSession(p, b, remote, signal);
    first.rpc.close();
    const { rpc } = await openSession(p, b, remote, signal);
    const answer = "PING-" + randomBytes(6).toString("hex");
    try {
      await credential(p, b);
      await mark("sent");
      const reply = await rpc.prompt("只回复 " + answer + "，不调用任何工具。", 1);
      const match =
        reply.turn.stop === "end_turn" && reply.text === answer && !reply.turn.tools.length;
      await mark("done", undefined, match ? "matched" : "mismatch");
      return {
        tag,
        simulated: b.simulated,
        account: b.account,
        generation: b.generation,
        task: digest(remote).slice(0, 10),
        startup: 1,
        loads: 2,
        prompts: 1,
        match,
        stop: reply.turn.stop,
        tokens: reply.turn.tokens,
      };
    } finally {
      rpc.close();
    }
  } catch (e) {
    await mark("uncertain", undefined, e instanceof AutoError ? e.code : "provider_failed");
    throw new AutoError("dispatch_uncertain");
  }
}
