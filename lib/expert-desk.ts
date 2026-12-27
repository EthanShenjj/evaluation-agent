import { z } from "zod";
import { digest, readTrial, transaction, datasetById } from "./storage";
import { assertClean, sanitizeText, secretField } from "./issue-redaction";
import { verdicts, dispute, unanimous, type Ballot, type DeskItem, type Inbox } from "./expert";
import {
  assigned,
  task,
  votes,
  standard,
  ExpertConflict,
  type Task,
  type Vote,
} from "./expert-tasks";

const key = z.string().regex(/^ekx_[a-f0-9]{48}$/);
const input = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("expertInbox"), key }),
  z.strictObject({ type: z.literal("expertItem"), key, id: z.uuid() }),
  z.strictObject({
    type: z.literal("expertVote"),
    key,
    id: z.uuid(),
    position: z.int().min(0).max(499),
    revision: z.int().min(0),
    submit: z.boolean(),
    labels: z.array(z.enum([...verdicts, ""])).max(12),
    note: z.string().trim().max(1000),
  }),
]);
export const deskActions = input.options.map((x) => x.shape.type.value);
function redact(x: unknown, depth = 0): unknown {
  if (depth > 20) return "[已截断]";
  if (typeof x === "string") {
    if (/^[\s]*[\[{]/.test(x)) {
      try {
        // A JSON-encoded prompt is still text, including when it contains an object.
        return JSON.stringify(redact(JSON.parse(x), depth + 1));
      } catch {
        /* plain text */
      }
    }
    return sanitizeText(x);
  }
  if (Array.isArray(x)) return x.map((y) => redact(y, depth + 1));
  if (x && typeof x === "object")
    return Object.fromEntries(
      Object.entries(x).map(([k, v]) => [
        sanitizeText(k),
        secretField(k) ? "[凭据]" : redact(v, depth + 1),
      ]),
    );
  return x;
}
function peerVotes(t: Task, rows: Vote[], idx: number) {
  return rows
    .filter((v) => v.submitted && v.idx === idx && t.config.reviewers.includes(v.person_id))
    .map((v) => v.ballot);
}
export async function deskCommand(space: string, body: unknown) {
  const a = input.parse(body);
  return transaction(async (db) => {
    const user = (
      await db.query<{ id: string; name: string }>(
        "SELECT id,name FROM ek_expert_people WHERE space=$1 AND fingerprint=$2 FOR SHARE",
        [space, digest(a.key)],
      )
    ).rows[0];
    if (!user) throw Error("评审码无效或已被重置，请核对项目");
    if (a.type === "expertInbox") {
      const list = await assigned(db, space, user.id);
      return {
        person: user.name,
        tasks: list
          .map((t) => {
            const total = t.state === "blind" ? t.indices.length : t.disputed.length;
            return {
              id: t.id,
              name: t.name,
              total,
              left: total - (t.counts[user.id] || 0),
              role: t.state === "blind" ? ("review" as const) : ("arbitrate" as const),
            };
          })
          .filter((x) => x.left > 0),
      } satisfies Inbox;
    }
    const t = await task(db, space, a.id, a.type === "expertVote");
    const arbitrate = t.state === "arbitration";
    if (
      !(arbitrate
        ? t.config.arbiter === user.id
        : t.state === "blind" && t.config.reviewers.includes(user.id))
    )
      throw new ExpertConflict("任务已结束或未分配给当前专家");
    const indices = arbitrate ? t.disputed : t.indices;
    const mine = (
      await db.query<Vote>(
        "SELECT * FROM ek_expert_votes WHERE space=$1 AND task_id=$2 AND person_id=$3",
        [space, t.id, user.id],
      )
    ).rows;
    const done = new Set(mine.filter((x) => x.submitted).map((x) => x.idx));
    const position = indices.findIndex((i) => !done.has(i));
    if (position < 0) throw new ExpertConflict("本次评审已全部提交");
    const idx = indices[position],
      draft = mine.find((x) => x.idx === idx);
    const { dimensions } = await standard(db, space, t.config.standardId);
    const peers = arbitrate ? peerVotes(t, await votes(db, space, t.id, idx), idx) : [];
    if (a.type === "expertItem") {
      const trial = await readTrial(space, t.run_id, idx, db);
      const {
        rows: [r],
      } = await db.query(
        "SELECT summary->'dataset'->>'id' dataset FROM ek_runs WHERE space=$1 AND id=$2",
        [space, t.run_id],
      );
      const dataset = await datasetById(space, r.dataset, db);
      const c = dataset?.cases.find((x) => x.id === trial.caseId);
      if (!c) throw Error("原始用例无法读取");
      // Explicit allow-list: no agent identity, automatic scores, review, raw media or logs.
      const evidence = redact({
        input: c.input,
        reference: c.reference,
        expected: c.expected,
        operators: c.operators,
        required: c.required,
        forbidden: c.forbidden,
        trajectory: c.trajectory,
        outcome: trial.outcome,
        trace: trial.trace,
        traceMeta: trial.traceMeta,
        error: trial.error,
      }) as DeskItem["evidence"];
      return {
        id: t.id,
        name: t.name,
        position,
        description: dimensions.map(({ title, guide, required }) => ({ title, guide, required })),
        evidence,
        votes: arbitrate ? peers : undefined,
        draft: draft?.ballot,
        revision: draft?.revision || 0,
        remaining: indices.length - done.size,
      } satisfies DeskItem;
    }
    if (a.position !== position || a.revision !== (draft?.revision || 0))
      throw new ExpertConflict("评审进度已变化，请重新领取");
    if (a.labels.length !== dimensions.length || (a.submit && a.labels.some((x) => !x)))
      throw Error("请逐项完成评审");
    if (a.submit && (arbitrate || a.labels.some((x) => x !== "pass")) && !a.note)
      throw Error("请填写判定依据");
    if (arbitrate && a.labels.some((x, i) => unanimous(peers, i) && x !== peers[0].labels[i]))
      throw Error("仲裁不能改写一致项");
    assertClean(a.note);
    await db.query(
      `INSERT INTO ek_expert_votes(space,task_id,idx,person_id,ballot,revision,submitted,updated)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8)
 ON CONFLICT(space,task_id,idx,person_id) DO UPDATE SET ballot=excluded.ballot,revision=excluded.revision,
 submitted=excluded.submitted,updated=excluded.updated WHERE NOT ek_expert_votes.submitted`,
      [
        space,
        t.id,
        idx,
        user.id,
        { labels: a.labels, note: a.note },
        a.revision + 1,
        a.submit,
        Date.now(),
      ],
    );
    if (a.submit && done.size + 1 === indices.length) {
      const all = (await votes(db, space, t.id)).filter((v) => v.submitted);
      if (arbitrate || all.length === t.indices.length * t.config.reviewers.length) {
        const conflicts = arbitrate
          ? t.disputed
          : t.indices.filter((i) => dispute(peerVotes(t, all, i)));
        await db.query("UPDATE ek_expert_tasks SET disputed=$3,state=$4 WHERE space=$1 AND id=$2", [
          space,
          t.id,
          conflicts,
          !arbitrate && conflicts.length ? "arbitration" : "complete",
        ]);
      }
    }
    return { revision: a.revision + 1 };
  });
}
