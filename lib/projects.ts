import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { initialize, project, projectKey, storage, transaction, type Project } from "./storage";

const builtins = [
  { space: "demo", name: "示例项目" },
  { space: "local", name: "本地项目" },
];
export class ProjectError extends Error {}
export const spaceSchema = z.string().regex(projectKey, "项目无效");
export async function getRedactionSalt(space: string, db: Pool | PoolClient = storage().db) {
  const { rows: [row] } = await db.query<{ redaction_salt: string }>(
    "SELECT redaction_salt FROM ek_spaces WHERE space=$1",
    [space],
  );
  if (!row?.redaction_salt) throw new ProjectError("项目不存在");
  return row.redaction_salt;
}
const nameSchema = z.string()
  .trim()
  .normalize()
  .min(1)
  .max(48)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u)
  .refine((name) => !builtins.some((p) => p.name === name), "项目名称已使用");
const createSchema = z.object({ name: nameSchema }).strict();
const renameSchema = createSchema.extend({
  space: spaceSchema.refine((s) => s.startsWith("p-"), "内置项目不支持改名"),
});

// The local project's internal id already encodes the EVAL_DATA_DIR namespace.
// Never expose an internal storage prefix as a selectable project key.
async function registered() {
  const namespace = project("local").id;
  const { rows } = await storage().db.query<{ space: string; name: string }>(
    "SELECT space,name FROM ek_projects WHERE namespace=$1 ORDER BY seq",
    [namespace],
  );
  const prefix = namespace.replace(/local$/, "");
  return rows.map((r) => {
    const space = r.space.slice(prefix.length);
    if (!space.startsWith("p-") || project(space).id !== r.space) throw new ProjectError("项目索引异常");
    return { space, name: r.name };
  });
}
export async function listProjects() {
  return [...builtins, ...(await registered())];
}

export async function saveProject(body: unknown, rename = false) {
  const { name, space } = rename
    ? renameSchema.parse(body)
    : { ...createSchema.parse(body), space: "p-" + randomUUID() };
  const p = project(space);
  const namespace = project("local").id;
  try {
    await transaction(async (db) => {
      if (rename) {
        const result = await db.query(
          "UPDATE ek_projects SET name=$3 WHERE space=$1 AND namespace=$2",
          [p.id, namespace, name],
        );
        if (!result.rowCount) throw new ProjectError("项目不存在");
      } else {
        await db.query("INSERT INTO ek_spaces(space) VALUES($1)", [p.id]);
        await db.query("INSERT INTO ek_projects(space,namespace,name) VALUES($1,$2,$3)", [
          p.id, namespace, name,
        ]);
        await mkdir(p.dir, { recursive: true, mode: 0o700 });
      }
    });
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw new ProjectError("项目名称已使用");
    throw e;
  }
  return { space, name };
}

export async function openProject(space: unknown) {
  const p = project(spaceSchema.parse(space));
  if (p.space.startsWith("p-")) {
    const { rowCount } = await storage().db.query(
      "SELECT 1 FROM ek_projects WHERE space=$1 AND namespace=$2",
      [p.id, project("local").id],
    );
    if (!rowCount) throw new ProjectError("项目不存在");
  } else {
    const { rowCount } = await storage().db.query("SELECT 1 FROM ek_spaces WHERE space=$1", [p.id]);
    if (!rowCount) await initialize(p);
  }
  return p;
}

// Poll only initialized projects. Limit concurrency because each queue runner
// holds a session lock and needs another pool connection for checkpoints.
export async function activeProjects() {
  const ids = builtins.map((b) => project(b.space));
  const { rows } = await storage().db.query<{ space: string }>(
    "SELECT space FROM ek_spaces WHERE space=ANY($1::text[])",
    [ids.map((p) => p.id)],
  );
  return [
    ...ids.filter((p) => rows.some((r) => r.space === p.id)),
    ...(await registered()).map((r) => project(r.space)),
  ];
}

export function pollProjects(
  action: (p: Project) => Promise<unknown>,
  interval: number,
  label: string,
) {
  const pending = new Map<string, Project>();
  const running = new Set<string>();
  function pump() {
    while (running.size < 2 && pending.size) {
      const p = pending.values().next().value!;
      pending.delete(p.id);
      running.add(p.id);
      void action(p)
        .catch(() => console.error(label + "暂不可用，请检查本机存储", p.space))
        .finally(() => {
          running.delete(p.id);
          pump();
        });
    }
  }
  async function tick() {
    let delay = interval;
    try {
      for (const p of await activeProjects()) if (!running.has(p.id)) pending.set(p.id, p);
      pump();
    } catch {
      delay = Math.max(interval, 10000);
      console.error(label + "无法读取项目列表，请检查本机存储");
    }
    setTimeout(tick, delay).unref();
  }
  void tick();
}
