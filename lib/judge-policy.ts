import { z } from "zod";
import { digest, storage, transaction, type Project } from "./storage";
import type { Connection } from "./engine";
import { fieldsFor, loopback, rulesOnly, type Metric, type PolicyInput } from "./judge-fields";

export const judgeSQL = `
  CREATE TABLE IF NOT EXISTS ek_judge_policies (
    space text REFERENCES ek_spaces ON DELETE CASCADE,
    revision integer NOT NULL,
    config jsonb NOT NULL,
    created timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (space, revision)
  );
  CREATE TABLE IF NOT EXISTS ek_judge_audit (
    space text REFERENCES ek_spaces ON DELETE CASCADE,
    seq bigserial PRIMARY KEY,
    recorded timestamptz NOT NULL DEFAULT now(),
    detail jsonb NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ek_judge_audit_recent ON ek_judge_audit(space, seq DESC);
`;
const configSchema = z
  .object({
    target: z.enum(["rules", "local", "private", "cloud"]),
    connectionId: z.string().max(128),
    fields: z
      .array(
        z.enum(["input", "reply", "tools", "args", "outputs", "rubric", "reference", "expected"]),
      )
      .max(8),
    metrics: z.array(z.enum(["rubric", "argument", "completion", "efficiency"])).max(4),
  })
  .strict();
const savedSchema = configSchema.extend({ binding: z.string() });
export type JudgePolicy = PolicyInput & { binding: string; space: string; revision: number };
export const disabled = (space: string): JudgePolicy => ({
  ...rulesOnly,
  space,
  revision: 0,
  binding: "",
});

export async function getJudgePolicy(space: string, revision?: number): Promise<JudgePolicy> {
  if (revision === 0) return disabled(space);
  const {
    rows: [row],
  } = await storage().db.query(
    "SELECT revision,config FROM ek_judge_policies WHERE space=$1 AND ($2::integer IS NULL OR revision=$2) ORDER BY revision DESC LIMIT 1",
    [space, revision ?? null],
  );
  if (!row) {
    if (revision != null) throw Error("原评审授权不可用，请重新提交");
    return disabled(space);
  }
  return { ...savedSchema.parse(row.config), space, revision: row.revision };
}

export function bindConnection(c: Connection) {
  return digest(JSON.stringify([c.id, c.protocol, c.url, c.model]));
}
export async function readJudgeConnection(space: string, id: string): Promise<Connection> {
  const {
    rows: [entry],
  } = await storage().db.query(
    "SELECT value FROM ek_assets WHERE space=$1 AND kind='connections' AND id=$2",
    [space, id],
  );
  if (!entry || entry.value.protocol !== "chat") throw Error("本项目没有对应的评审模型连接");
  return entry.value;
}

export async function saveJudgePolicy(p: Project, input: unknown, revision: number) {
  const data = configSchema.parse(input);
  let binding = "";
  if (data.target === "rules") Object.assign(data, rulesOnly);
  else {
    if (!data.metrics.length) throw Error("请选择至少一项模型评审指标");
    const connection = await readJudgeConnection(p.id, data.connectionId);
    if (loopback(connection.url) !== (data.target === "local"))
      throw Error("本机和外部连接必须按实际地址分别授权");
    binding = bindConnection(connection);
    for (const metric of data.metrics)
      if (fieldsFor(data, metric).missing.length)
        throw Error("评审需要的字段未勾选，请检查授权预览");
    if (!data.fields.includes("tools") && data.fields.some((f) => f === "args" || f === "outputs"))
      throw Error("发送参数或返回值时需允许工具名称");
  }
  return transaction(async (db) => {
    await db.query("SELECT space FROM ek_spaces WHERE space=$1 FOR UPDATE", [p.id]);
    const {
      rows: [row],
    } = await db.query(
      "SELECT coalesce(max(revision),0) AS revision FROM ek_judge_policies WHERE space=$1",
      [p.id],
    );
    if (row.revision !== revision) throw Error("授权已变化，请刷新页面后再修改");
    const record = { ...data, binding };
    await db.query("INSERT INTO ek_judge_policies(space,revision,config) VALUES($1,$2,$3)", [
      p.id,
      revision + 1,
      record,
    ]);
    return { ...record, space: p.id, revision: revision + 1 };
  });
}

// No change to a queued job may broaden the data categories it can send.
export function grantFor(
  space: string,
  frozen: JudgePolicy,
  current: JudgePolicy,
  metric: Metric,
  c: Connection,
) {
  if (
    [current, frozen].some(
      (policy) =>
        policy.space !== space ||
        policy.target === "rules" ||
        policy.target !== frozen.target ||
        policy.connectionId !== c.id ||
        policy.binding !== bindConnection(c) ||
        !policy.metrics.includes(metric),
    )
  )
    throw Error("项目未授权此评审指标或模型，请在评分器中检查评审策略");
  const target = { ...current, fields: frozen.fields.filter((k) => current.fields.includes(k)) };
  const { missing, fields } = fieldsFor(target, metric);
  if (missing.length) throw Error("评审需要的字段不再允许发送");
  return {
    metric,
    fields,
    connectionId: c.id,
    target: current.target,
    model: c.model,
    submittedRevision: frozen.revision,
    revision: current.revision,
  };
}

export async function authorize(p: Project, frozen: JudgePolicy, metric: Metric, c: Connection) {
  const [current, stored] = await Promise.all([
    getJudgePolicy(p.id),
    readJudgeConnection(p.id, c.id),
  ]);
  if (bindConnection(c) !== bindConnection(stored)) throw Error("评审连接已变更，请重新授权");
  return grantFor(p.id, frozen, current, metric, stored);
}

export async function startAudit(space: string, grant: ReturnType<typeof grantFor>) {
  const {
    rows: [entry],
  } = await storage().db.query(
    `INSERT INTO ek_judge_audit(space,detail)
     SELECT $1,$2::jsonb WHERE (SELECT max(revision) FROM ek_judge_policies WHERE space=$1)=$3 RETURNING seq`,
    [space, { ...grant, state: "started" }, grant.revision],
  );
  if (!entry) throw Error("发送前授权已变更，已取消本次评审");
  return async (state: "ok" | "error", ms: number, tokens: number) => {
    await storage().db.query(
      "UPDATE ek_judge_audit SET detail=detail||$3::jsonb WHERE space=$1 AND seq=$2",
      [space, entry.seq, { state, ms, tokens }],
    );
  };
}
