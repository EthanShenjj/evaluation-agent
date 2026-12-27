import { randomInt, randomUUID } from "node:crypto";
import { addRubric } from "./store";
import { z } from "zod";
import type { PoolClient } from "pg";
import {
  analyze,
  sample,
  tags,
  type Annotation,
  type Assessment,
  type Calibration,
  type CalibrationPage,
  type CalibrationResult,
  type CalibrationState,
  type CalibrationSummary,
  type Evidence,
  type Preview,
} from "./calibration";
import type { ReportIndex, Summary } from "./engine";
import { datasetById, readRun, readTrial, storage, transaction, type Project } from "./storage";

const id = z.uuid(),
  name = z.string().trim().min(1).max(100);
const seed = z.int().min(0).max(4294967295);
const revision = z.int().positive();
const index = z.int().min(0).max(499);
const key = z.string().regex(/^[\w-]+$/);
const action = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("createCalibration"),
    id,
    name,
    runId: key,
    seed,
    count: z.int().min(1).max(100),
    reserve: z.int().min(0).max(99),
  }),
  z.strictObject({
    type: z.literal("labelCalibration"),
    id,
    index,
    revision,
    taskRevision: revision.optional(),
    label: z.enum(["pass", "fail", "unsure"]),
    tag: z.enum(tags).optional(),
    note: z.string().trim().max(1000).default(""),
  }),
  z.strictObject({
    type: z.literal("submitCalibration"),
    id,
    revision,
    finishInsufficient: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("finalizeCalibration"),
    id,
    revision,
    candidate: z.int().min(1).max(100),
  }),
  z.strictObject({ type: z.literal("saveCalibratedRubric"), id, revision, name }),
]);
export const calibrationActions = action.options.map((s) => s.shape.type.value);
export class CalibrationConflict extends Error {
  constructor() {
    super("记录已在其他页面更新，请刷新后核对");
  }
}
type Head = {
  id: string;
  name: string;
  run_id: string;
  revision: number;
  state: CalibrationState;
  preview: Preview;
  reviewed: number;
  reused: boolean;
  summary: Summary;
  threshold: number;
  result: CalibrationResult | null;
  candidate: number | null;
  saved_id: string | null;
};
type Row = {
  idx: number;
  case_id: string;
  attempt: number;
  held: boolean;
  score: number;
  line: number | null;
  revision: number;
  label: Annotation["label"];
  tag: string | null;
  note: string;
};
function annotation(r: Row): Annotation {
  return {
    index: r.idx,
    caseId: r.case_id,
    attempt: r.attempt,
    label: r.label,
    tag: r.tag,
    note: r.note,
    revision: r.revision,
  };
}
function assessment(r: Row): Assessment {
  if (!r.label) throw Error("请先完成全部标注");
  return {
    ...annotation(r),
    label: r.label,
    score: r.score,
    override: r.line ?? undefined,
    held: r.held,
  };
}
async function head(db: PoolClient, space: string, taskId: string, write = false) {
  const {
    rows: [task],
  } = await db.query<Head>(
    `SELECT c.*,r.summary FROM ek_calibrations c JOIN ek_runs r
 ON r.space=c.space AND r.id=c.run_id WHERE c.space=$1 AND c.id=$2 FOR ${write ? "UPDATE" : "SHARE"} OF c`,
    [space, taskId],
  );
  if (!task) throw Error("校准任务不存在");
  return task;
}
async function readRows(db: PoolClient, space: string, task: Head) {
  const { rows } = await db.query<Row>(
    `SELECT * FROM ek_calibration_items WHERE space=$1 AND calibration_id=$2 ORDER BY position`,
    [space, task.id],
  );
  if (rows.length !== task.preview.selected) throw Error("标注样本不完整");
  return rows;
}

export async function calibrationList(p: Project, before?: string): Promise<CalibrationPage> {
  if (before !== undefined)
    z.string()
      .regex(/^[1-9]\d{0,17}$/)
      .parse(before);
  const { rows } = await storage().db.query<CalibrationSummary & { cursor: string }>(
    `
 SELECT c.id,c.run_id AS "runId",c.name,c.state,c.sort_id AS cursor,
 (extract(epoch FROM c.updated_at)*1000)::float8 AS updated,
 r.summary->>'name' AS report,r.summary->'rubric'->>'name' AS rubric,
 (c.preview->>'selected')::int AS total,
 (SELECT count(label)::int FROM ek_calibration_items i WHERE i.space=c.space AND i.calibration_id=c.id) AS done
 FROM ek_calibrations c JOIN ek_runs r ON r.space=c.space AND r.id=c.run_id
 WHERE c.space=$1 AND ($2::bigint IS NULL OR c.sort_id<$2)
 ORDER BY c.sort_id DESC LIMIT 31`,
    [p.id, before],
  );
  return {
    rows: rows.slice(0, 30).map(({ cursor, ...r }) => r),
    before: rows.length > 30 ? rows[29].cursor : undefined,
  };
}

export async function calibrationDetail(p: Project, taskId: string): Promise<Calibration> {
  return transaction(async (db) => {
    const t = await head(db, p.id, id.parse(taskId));
    const rows = await readRows(db, p.id, t);
    const rubric = t.summary.rubric!;
    const base = {
      id: t.id,
      name: t.name,
      runId: t.run_id,
      revision: t.revision,
      total: rows.length,
      report: t.summary.name,
      rubric: rubric.name,
      dimensions: rubric.dimensions,
    };
    if (t.state === "labeling") return { ...base, state: t.state, items: rows.map(annotation) };
    return {
      ...base,
      state: t.state,
      items: rows.filter((r) => !r.held || !!t.result?.validation).map(assessment),
      threshold: t.threshold,
      candidate: t.candidate,
      savedId: t.saved_id,
      result: t.result,
      reviewed: t.reviewed,
      reused: t.reused,
      reserve: t.preview.reserve,
      reservedTrials: t.preview.reservedTrials,
    };
  });
}

export async function calibrationItem(p: Project, taskId: string, idx: number): Promise<Evidence> {
  return transaction(async (db) => {
    const t = await head(db, p.id, id.parse(taskId));
    const {
      rows: [row],
    } = await db.query<Row>(
      "SELECT * FROM ek_calibration_items WHERE space=$1 AND calibration_id=$2 AND idx=$3",
      [p.id, t.id, index.parse(idx)],
    );
    if (!row || (row.held && t.state !== "labeling" && !t.result?.validation))
      throw Error("未找到可见的样本");
    const dataset = await datasetById(p.id, t.summary.dataset.id, db);
    const task = dataset?.cases.find((c) => c.id === row.case_id);
    const trial = await readTrial(p.id, t.run_id, idx, db);
    if (!task || trial.caseId !== task.id || trial.attempt !== row.attempt)
      throw Error("原始证据与标注样本不符");
    // Never return the full Trial: reviews, verdicts, media and debug logs are out of scope.
    const { id: caseId, input, expected, operators, reference, required, forbidden } = task;
    return {
      task: { id: caseId, input, expected, operators, reference, required, forbidden },
      outcome: trial.outcome,
      trace: trial.trace.map(({ tool, args, result, ok }) => ({ tool, args, result, ok })),
      ...(t.state === "labeling" ? {} : { details: trial.judge?.details }),
    };
  });
}
const optionalInt = z
  .string()
  .regex(/^\d{1,10}$/)
  .transform(Number)
  .optional();
export async function calibrationQuery(p: Project, params: URLSearchParams) {
  const { view, id: taskId = "", ...q } = Object.fromEntries(params);
  switch (view) {
    case "calibrations":
      return calibrationList(p, q.before);
    case "calibration":
      return calibrationDetail(p, taskId);
    case "calibrationItem":
      return calibrationItem(p, taskId, index.parse(optionalInt.parse(q.index)));
    case "calibrationPreview": {
      const r = (await readRun(p.id, key.parse(taskId), true)) as ReportIndex;
      const s = seed.optional().parse(optionalInt.parse(q.seed)) ?? randomInt(4294967296);
      const { preview } = sample(r, s, optionalInt.parse(q.count), optionalInt.parse(q.reserve));
      const {
        rows: [active],
      } = await storage().db.query(
        "SELECT id FROM ek_calibrations WHERE space=$1 AND run_id=$2 AND state<>'finalized' ORDER BY sort_id DESC LIMIT 1",
        [p.id, r.id],
      );
      return { ...preview, active: active?.id };
    }
    default:
      throw Error("无法识别的校准查询");
  }
}

type Create = Extract<z.infer<typeof action>, { type: "createCalibration" }>;
async function create(db: PoolClient, p: Project, a: Create) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [p.id + "-calibration"]);
  const {
    rows: [existing],
  } = await db.query<Head>("SELECT * FROM ek_calibrations WHERE space=$1 AND id=$2", [p.id, a.id]);
  if (existing) {
    if (
      existing.name !== a.name ||
      existing.run_id !== a.runId ||
      existing.preview.seed !== a.seed ||
      existing.preview.count !== a.count ||
      existing.preview.reserve !== a.reserve
    )
      throw new CalibrationConflict();
    return { id: a.id };
  }
  const r = (await readRun(p.id, a.runId, true, db)) as ReportIndex;
  const { items, preview } = sample(r, a.seed, a.count, a.reserve);
  if (!items.length) throw Error("没有可标注样本");
  const reviewed = items.filter((t) => r.trials[t.index].review).length;
  await db.query(
    `INSERT INTO ek_calibrations(space,id,run_id,name,preview,rubric_id,threshold,reviewed,reused)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,EXISTS(SELECT 1 FROM ek_calibrations WHERE space=$1 AND run_id=$3))`,
    [p.id, a.id, a.runId, a.name, preview, r.rubric!.id, r.rubric!.threshold, reviewed],
  );
  await db.query(
    `INSERT INTO ek_calibration_items(space,calibration_id,run_id,idx,position,case_id,attempt,held,score,line)
 SELECT $1,$2,$3,idx,position,case_id,attempt,held,score,line FROM json_to_recordset($4::json)
 AS x(idx int,position int,case_id text,attempt int,held boolean,score float8,line int)`,
    [
      p.id,
      a.id,
      a.runId,
      JSON.stringify(
        items.map((t, position) => ({
          idx: t.index,
          position,
          case_id: t.caseId,
          attempt: t.attempt,
          held: t.held,
          score: t.score,
          line: t.override,
        })),
      ),
    ],
  );
  return { id: a.id };
}
const bump = "revision=revision+1,updated_at=clock_timestamp(),sort_id=DEFAULT";
export async function calibrationCommand(p: Project, body: unknown) {
  const a = action.parse(body);
  return transaction(async (db) => {
    if (a.type === "createCalibration") return create(db, p, a);
    const t = await head(db, p.id, a.id, true);
    const args = [p.id, t.id];
    if (a.type === "saveCalibratedRubric") {
      if (t.saved_id) return { id: t.id, savedId: t.saved_id };
      if (t.revision !== a.revision) throw new CalibrationConflict();
      if (
        t.state !== "finalized" ||
        t.result?.reason !== "candidate" ||
        !t.candidate ||
        !t.result.tuning.adjustable
      )
        throw Error("尚未确定可另存的候选及格线");
      const rubric = t.summary.rubric!;
      const savedId = randomUUID();
      await addRubric(db, p.id, savedId, {
        name: a.name,
        connectionId: rubric.connectionId,
        dimensions: rubric.dimensions,
        threshold: t.candidate,
      });
      await db.query(`UPDATE ek_calibrations SET ${bump},saved_id=$3 WHERE space=$1 AND id=$2`, [
        ...args,
        savedId,
      ]);
      return { id: t.id, savedId };
    }
    if (a.type === "finalizeCalibration") {
      if (t.state !== "analyzing" || t.revision !== a.revision) throw new CalibrationConflict();
      const rows = (await readRows(db, p.id, t)).map(assessment);
      const tuning = analyze(
        rows.filter((r) => !r.held),
        t.threshold,
        a.candidate,
      );
      if (!tuning.adjustable && a.candidate !== t.threshold)
        throw Error("没有可调整默认及格线的有效样本");
      const result: CalibrationResult = {
        reason: a.candidate === t.threshold ? "original" : "candidate",
        tuning,
        validation: t.preview.reserve
          ? analyze(
              rows.filter((r) => r.held),
              t.threshold,
              a.candidate,
            )
          : undefined,
      };
      await db.query(
        `UPDATE ek_calibrations SET ${bump},state='finalized',candidate=$3,result=$4 WHERE space=$1 AND id=$2`,
        [...args, a.candidate, result],
      );
      return { id: t.id };
    }
    if (t.state !== "labeling") throw new CalibrationConflict();
    if (a.type === "labelCalibration") {
      if (a.taskRevision !== undefined && t.revision !== a.taskRevision)
        throw new CalibrationConflict();
      if (a.label !== "pass" && !a.note) throw Error("请填写具体依据");
      const {
        rows: [changed],
      } = await db.query<Row>(
        `UPDATE ek_calibration_items
       SET label=$4,tag=$5,note=$6,revision=revision+1,updated_at=now()
       WHERE space=$1 AND calibration_id=$2 AND idx=$3 AND revision=$7 RETURNING *`,
        [...args, a.index, a.label, a.label === "pass" ? null : a.tag, a.note, a.revision],
      );
      if (!changed) throw new CalibrationConflict();
      await db.query(`UPDATE ek_calibrations SET ${bump} WHERE space=$1 AND id=$2`, args);
      const {
        rows: [progress],
      } = await db.query(
        "SELECT count(label)::int AS done FROM ek_calibration_items WHERE space=$1 AND calibration_id=$2",
        args,
      );
      return {
        id: t.id,
        item: annotation(changed),
        revision: t.revision + 1,
        done: progress.done as number,
      };
    }
    if (a.revision !== t.revision) throw new CalibrationConflict();
    const rows = (await readRows(db, p.id, t)).map(assessment);
    const tuning = analyze(
      rows.filter((r) => !r.held),
      t.threshold,
      t.threshold,
    );
    if (!tuning.valid && !a.finishInsufficient) return { id: t.id, needsConfirmation: true };
    const result = tuning.valid ? null : { reason: "insufficient", tuning };
    await db.query(
      `UPDATE ek_calibrations SET ${bump},state=$3,result=$4 WHERE space=$1 AND id=$2`,
      [...args, result ? "finalized" : "analyzing", result],
    );
    return { id: t.id };
  });
}
