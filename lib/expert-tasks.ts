import { randomInt, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Run } from "./engine";
import type { Assignment, Ballot, Board, Person, Standard, TaskHead, TaskState } from "./expert";
import { storage } from "./storage";

export class ExpertConflict extends Error {}
export type Task = {
  id: string;
  name: string;
  config: Assignment;
  indices: number[];
  disputed: number[];
  run_id: string;
  state: TaskState;
  created: string;
  set_name: string | null;
  run_name: string;
  counts: Record<string, number>;
};
export type Vote = {
  idx: number;
  person_id: string;
  submitted: boolean;
  ballot: Ballot;
  revision: number;
};
export function summary(t: Task): TaskHead {
  const { reviewers, arbiter } = t.config;
  return {
    ...t.config,
    id: t.id,
    name: t.name,
    runId: t.run_id,
    runName: t.run_name,
    created: Number(t.created),
    state: t.state,
    total: t.indices.length,
    counts: t.counts,
    submitted: reviewers.reduce((s, id) => s + (t.counts[id] || 0), 0),
    disputed: t.disputed.length,
    resolved: arbiter ? t.counts[arbiter] || 0 : 0,
    setName: t.set_name ?? undefined,
  };
}
const heads = `SELECT e.*,r.summary->>'name' run_name,
 COALESCE((SELECT jsonb_object_agg(person_id,n) FROM
  (SELECT person_id,count(*) n FROM ek_expert_votes v WHERE v.space=e.space AND v.task_id=e.id AND v.submitted GROUP BY person_id) counts),'{}') counts
 FROM ek_expert_tasks e JOIN ek_runs r ON e.space=r.space AND e.run_id=r.id WHERE e.space=$1`;

export async function task(db: PoolClient, space: string, id: string, write = false) {
  const t = (
    await db.query<Task>(heads + " AND e.id=$2 FOR " + (write ? "UPDATE" : "SHARE") + " OF e", [
      space,
      id,
    ])
  ).rows[0];
  if (!t) throw Error("找不到专家任务");
  return t;
}
export async function votes(db: PoolClient, space: string, id: string, index?: number) {
  return (
    await db.query<Vote>(
      `SELECT idx,person_id,ballot,revision,submitted FROM ek_expert_votes
 WHERE space=$1 AND task_id=$2 AND ($3::int IS NULL OR idx=$3) ORDER BY idx,person_id`,
      [space, id, index ?? null],
    )
  ).rows;
}
export async function standard(db: PoolClient, space: string, id: string) {
  const s = (
    await db.query<Standard>(
      "SELECT id,name,version,dimensions FROM ek_expert_standards WHERE space=$1 AND id=$2",
      [space, id],
    )
  ).rows[0];
  if (!s) throw Error("找不到专家评分标准");
  return s;
}
export async function board(space: string): Promise<Board> {
  const { db } = storage();
  const [people, standards, tasks] = await Promise.all([
    db.query<Person>("SELECT id,name FROM ek_expert_people WHERE space=$1 ORDER BY name", [space]),
    db.query<Standard>(
      "SELECT id,name,version,dimensions FROM ek_expert_standards WHERE space=$1 ORDER BY seq DESC",
      [space],
    ),
    db.query<Task>(heads + " ORDER BY e.created DESC,e.id", [space]),
  ]);
  return { people: people.rows, standards: standards.rows, tasks: tasks.rows.map(summary) };
}
export async function reportTasks(space: string, runId: string) {
  const { rows } = await storage().db.query<Task>(
    heads + " AND e.run_id=$2 ORDER BY e.created DESC,e.id",
    [space, runId],
  );
  return rows.map(summary);
}
// Check a consistent snapshot, including archived reports, without reading private notes.
export async function verifyExpertTasks(space: string) {
  const {
    rows: [result],
  } = await storage().db.query(
    `
    SELECT count(*)::int AS total, count(e.set_name)::int AS sets,
      count(*) FILTER (WHERE
        s.id IS NULL OR cardinality(e.indices)=0 OR NOT e.disputed <@ e.indices
        OR cardinality(e.indices)<>(SELECT count(DISTINCT i) FROM unnest(e.indices) AS i
          WHERE i>=0 AND i<(r.summary->'stats'->>'total')::int)
        OR (e.set_name IS NOT NULL AND e.state<>'complete')
        OR (e.state='arbitration' AND cardinality(e.disputed)=0)
        OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(e.config->'reviewers') AS x(person)
          WHERE NOT EXISTS(SELECT 1 FROM ek_expert_people p WHERE p.space=e.space AND p.id=x.person))
        OR (e.config ? 'arbiter' AND NOT EXISTS(SELECT 1 FROM ek_expert_people p
          WHERE p.space=e.space AND p.id=e.config->>'arbiter'))
        OR v.invalid>0
        OR (e.state IN ('complete','arbitration') AND v.reviews<>cardinality(e.indices)*jsonb_array_length(e.config->'reviewers'))
        OR (e.state='complete' AND v.rulings<>cardinality(e.disputed))
      )::int AS bad
    FROM ek_expert_tasks e JOIN ek_runs r ON r.space=e.space AND r.id=e.run_id
    LEFT JOIN ek_expert_standards s ON s.space=e.space AND s.id=e.config->>'standardId'
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE submitted AND e.config->'reviewers' ? person_id) AS reviews,
        count(*) FILTER (WHERE submitted AND person_id=e.config->>'arbiter') AS rulings,
        count(*) FILTER (WHERE NOT (idx=ANY(e.indices))
          OR NOT ((e.config->'reviewers' ? person_id) OR (person_id=coalesce(e.config->>'arbiter','') AND idx=ANY(e.disputed)))
          OR jsonb_array_length(ballot->'labels')<>jsonb_array_length(s.dimensions)
          OR (submitted AND ballot->'labels' ? '')
        ) AS invalid
      FROM ek_expert_votes WHERE space=e.space AND task_id=e.id
    ) v WHERE e.space=$1`,
    [space],
  );
  if (result.bad) throw Error("专家任务的样本、成员、标准或评审记录不完整");
  return { total: Number(result.total), sets: Number(result.sets) };
}
export async function assigned(db: PoolClient, space: string, person: string) {
  return (
    await db.query<Task>(
      heads +
        ` AND ((e.state='blind' AND (e.config->'reviewers') ? $2)
 OR (e.state='arbitration' AND e.config->>'arbiter'=$2)) ORDER BY e.created DESC`,
      [space, person],
    )
  ).rows;
}
export async function validateAssignment(
  space: string,
  config: Assignment,
  total: number,
  db: Pick<PoolClient, "query"> = storage().db,
) {
  const people = [...config.reviewers, ...(config.arbiter ? [config.arbiter] : [])];
  const r = await db.query(
    `SELECT id FROM ek_expert_people WHERE space=$1 AND id=ANY($2::text[])
 AND EXISTS(SELECT 1 FROM ek_expert_standards WHERE space=$1 AND id=$3)`,
    [space, people, config.standardId],
  );
  if (r.rowCount !== people.length) throw Error("评审人或标准不属于当前项目");
  if (config.sample !== "all" && config.count > total)
    throw Error("抽样数不能超过单份报告的执行次数");
}
export async function createTask(
  db: PoolClient,
  space: string,
  run: Run,
  config: Assignment,
  name: string,
  id: string = randomUUID(),
) {
  await validateAssignment(space, config, run.trials.length, db);
  const indices = run.trials.map((_, i) => i);
  for (let i = indices.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  if (config.sample === "risk")
    indices.sort((a, b) => Number(run.trials[a].passed) - Number(run.trials[b].passed));
  const chosen = config.sample === "all" ? indices : indices.slice(0, config.count);
  // Hide risk ordering as well as automatic verdicts.
  await db.query(
    `INSERT INTO ek_expert_tasks(space,id,name,run_id,config,indices,state,created)
 VALUES($1,$2,$3,$4,$5,$6,'blind',$7)`,
    [space, id, name, run.id, config, chosen.sort((a, b) => a - b), Date.now()],
  );
  return { id };
}
