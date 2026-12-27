import { offlineTrajectory, type Trajectory } from "./trajectory";
import type { QualityPolicy, QualityResult } from "./quality";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { caseSchema, datasetSchema, type Dataset, type Case } from "./engine";
import {
  categories,
  risks,
  caseKey,
  findDuplicates,
  propose,
  sourceShape,
  stable,
  validInput,
} from "./issue";
import { assertClean, sanitizeText } from "./issue-redaction";
import {
  datasetById,
  digest,
  latestDataset,
  storage,
  transaction,
  writeDataset,
  type Project,
} from "./storage";
import type { TraceDetail } from "./traces";

export class IssueConflict extends Error {}
const conflict = (text: string): never => {
  throw new IssueConflict(text);
};
const uuid = z.uuid(),
  key = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const locator = {
  traceId: z.string().regex(/^[a-f0-9]{32}$/),
  spanId: z
    .string()
    .regex(/^(?:[a-f0-9]{16})?$/)
    .default(""),
};
const form = z
  .object({
    id: z.string().max(100),
    input: z.string().max(4000),
    trajectory: offlineTrajectory.optional(),
    fields: z
      .array(
        z
          .object({
            key: z.string().max(100),
            type: z.enum(["number", "string", "boolean", "null"]),
            op: z.enum(["eq", "neq", "contains", "gt", "gte", "lt", "lte"]),
            value: z.string().max(32000),
          })
          .strict(),
      )
      .max(100),
    required: z.array(z.string().max(100)).max(30),
    forbidden: z.array(z.string().max(100)).max(30),
    reference: z.string().max(8000),
    threshold: z.string().max(3),
  })
  .strict();
export type IssueForm = z.infer<typeof form>;
const meta = {
  qualityId: uuid.optional(),
  ...locator,
  category: z.enum(categories),
  severity: z.enum(risks),
  description: z.string().trim().min(1).max(1000),
  stamp: z.string().regex(/^[a-f0-9]{64}$/),
  confirmed: z.literal(true),
  id: uuid.optional(),
  revision: z.int().positive().optional(),
  requestId: uuid,
};
const preview = z
  .object({
    type: z.literal("previewIssueCase"),
    qualityId: uuid.optional(),
    ...locator,
    datasetId: key.optional(),
    item: caseSchema.optional(),
    issueId: uuid.optional(),
  })
  .strict();
const target = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("create"),
      name: z.string().trim().min(1).max(100),
      item: caseSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("append"),
      datasetId: key,
      item: caseSchema,
      acceptDifference: z.boolean().optional(),
    })
    .strict(),
  z.object({ kind: z.literal("link"), datasetId: key, caseId: key }).strict(),
]);
const conversion = z.discriminatedUnion("type", [
  z.object({ ...meta, type: z.literal("saveIssueDraft"), draft: form.optional() }).strict(),
  z
    .object({
      ...meta,
      type: z.literal("commitIssueCase"),
      target,
      reviewed: z.literal(true),
      manualReason: z.string().trim().max(500).optional(),
    })
    .strict(),
]);
export const issueActions = ["saveIssueDraft", "previewIssueCase", "commitIssueCase"];
export type Issue = {
  id: string;
  trace_id: string;
  span_id: string;
  category: (typeof categories)[number];
  severity: (typeof risks)[number];
  description: string;
  source_stamp: string;
  source_flags: {
    agent: string;
    version?: string;
    platform: string;
    manual: boolean;
    status: string;
  };
  draft: IssueForm | null;
  state: "open" | "resolved" | "ignored";
  current_link_id: string | null;
  revision: number;
  cycle: number;
  updated_at: string;
  phase: string;
};
export type IssueLink = {
  id: string;
  dataset_id: string;
  case_id: string;
  case_digest: string;
  origin_link_id: string;
  kind: string;
  name: string;
  version: number;
  created_at: string;
};
export type IssueDetail = {
  issue: Issue;
  links: IssueLink[];
  events: { action: string; note?: string; created_at: string; cycle: number; refs: Refs }[];
  sourceAvailable: boolean;
};
export type SourceRef = {
  id: string;
  case_id?: string;
  trace_id: string;
  span_id: string;
  category: string;
  origin_link_id?: string;
  kind?: string;
};
export type Refs = {
  id: string;
  revision: number;
  linkId?: string;
  caseId?: string;
  datasetId?: string;
  jobId?: string;
  verificationId?: string;
};
export type Preview = ReturnType<typeof propose> & {
  constraints?: { config: Trajectory; resultId: string; sourceRev: number; violations: string[] };
  stamp: string;
  missing: boolean;
  flags: Issue["source_flags"];
  matches: ReturnType<typeof findDuplicates>;
};
export function parseAction<T extends z.ZodType>(schema: T, x: unknown): z.infer<T> {
  const r = schema.safeParse(x);
  if (!r.success) throw Error("请检查问题字段、长度和确认项");
  return r.data;
}
async function snapshot(
  db: PoolClient,
  p: Project,
  loc: z.infer<typeof preview>,
  existing?: Issue,
) {
  const {
    rows: [r],
  } = await db.query("SELECT summary,spans FROM ek_traces WHERE space=$1 AND id=$2 FOR SHARE", [
    p.id,
    loc.traceId,
  ]);
  if (!r) {
    if (!existing || existing.trace_id !== loc.traceId || existing.span_id !== loc.spanId)
      throw Error("找不到来源运行");
    return {
      missing: true,
      flags: existing.source_flags,
      stamp: existing.source_stamp,
      manual: true,
      inputs: [],
      tools: [],
    };
  }
  const t: TraceDetail = { ...r.summary, spans: r.spans };
  const suggestion = propose(t, loc.spanId);
  return {
    ...suggestion,
    missing: false,
    stamp: digest(stable(sourceShape(t))),
    flags: {
      manual: suggestion.manual,
      agent: sanitizeText(t.agent),
      version: t.version ? sanitizeText(t.version) : undefined,
      platform: sanitizeText(t.platform),
      status: t.status,
    },
  };
}
export async function getIssue(db: PoolClient, space: string, id: string, lock = false) {
  const {
    rows: [row],
  } = await db.query<Issue>(
    "SELECT * FROM ek_issues WHERE space=$1 AND id=$2" + (lock ? " FOR UPDATE" : ""),
    [space, id],
  );
  if (!row) throw Error("找不到问题");
  return row;
}
export async function writeIssue(
  p: Project,
  a: { type: string; requestId: string; revision?: number; id?: string },
  run: (db: PoolClient, issue: Issue | undefined) => Promise<{ refs: Refs; note?: string }>,
): Promise<Refs> {
  return transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [p.id]);
    const hash = digest(stable(a));
    const {
      rows: [prior],
    } = await db.query(
      "SELECT request_digest,refs FROM ek_issue_events WHERE space=$1 AND request_id=$2",
      [p.id, a.requestId],
    );
    if (prior) {
      if (prior.request_digest !== hash) conflict("请求编号已使用，请重新确认");
      return prior.refs;
    }
    const issue = a.id ? await getIssue(db, p.id, a.id, true) : undefined;
    if (issue?.revision !== a.revision) conflict("问题已更新，请刷新后重新确认");
    const { refs, note } = await run(db, issue);
    const updated = await getIssue(db, p.id, refs.id);
    await db.query(
      "INSERT INTO ek_issue_events(space,issue_id,cycle,action,request_id,request_digest,refs,note,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [p.id, refs.id, updated.cycle, a.type, a.requestId, hash, refs, note, Date.now()],
    );
    return refs;
  });
}
type Target = z.infer<typeof target>;
async function linkCase(db: PoolClient, p: Project, id: string, target: Target) {
  let ds: Dataset, item: Case;
  if (target.kind === "create") {
    if (await latestDataset(db, p.id, target.name)) conflict("评测集名称已存在，请更换名称");
    item = target.item;
    ds = await writeDataset(
      db,
      p.id,
      null,
      randomUUID(),
      datasetSchema.parse({ name: target.name, cases: [item] }),
    );
  } else {
    const base = await datasetById(p.id, target.datasetId, db);
    if (!base) throw Error("评测集不存在");
    if ((await latestDataset(db, p.id, base.name))?.id !== base.id)
      conflict("评测集已更新，请刷新版本并重新预览");
    if (target.kind === "link") {
      const found = base.cases.find((c) => c.id === target.caseId);
      if (!found) throw Error("未找到关联用例");
      item = found;
      ds = base;
    } else {
      item = target.item;
      const matches = findDuplicates(item, base.cases);
      if (matches[0]?.kind === "exact") conflict("已存在相同用例，请关联已有用例");
      if (matches.some((m) => m.kind === "input") && !target.acceptDifference)
        conflict("相同输入存在不同规则，请先确认差异");
      if (base.cases.some((c) => c.id === item.id)) conflict("用例 ID 已存在，请更换 ID");
      if (base.cases.length >= 100) conflict("评测集已满，请关联已有用例或新建集合");
      ds = await writeDataset(
        db,
        p.id,
        base.id,
        randomUUID(),
        datasetSchema.parse({ name: base.name, cases: [...base.cases, item] }),
      );
    }
  }
  assertClean(item);
  if (!validInput(item.input)) throw Error("请补充能独立执行的用例输入");
  const link = randomUUID();
  const {
    rows: [row],
  } = await db.query(
    `INSERT INTO ek_issue_cases(space,id,issue_id,dataset_id,case_id,case_digest,origin_link_id,kind,created_at)
 VALUES($1,$2,$3,$4,$5,$6,$2,$7,$8) ON CONFLICT(space,issue_id,dataset_id,case_id) DO UPDATE SET case_digest=excluded.case_digest RETURNING id`,
    [p.id, link, id, ds.id, item.id, digest(caseKey(item)), target.kind, Date.now()],
  );
  return { linkId: row.id as string, caseId: item.id, datasetId: ds.id };
}
export async function issueCommand(p: Project, body: unknown): Promise<Refs | Preview> {
  if ((body as { type: string }).type === "previewIssueCase") {
    const a = parseAction(preview, body);
    return transaction(async (db) => {
      const existing = a.issueId ? await getIssue(db, p.id, a.issueId) : undefined;
      const src = await snapshot(db, p, a, existing);
      const ds = a.datasetId ? await datasetById(p.id, a.datasetId, db) : undefined;
      if (a.datasetId && !ds) throw Error("找不到评测集");
      let constraints: Preview["constraints"];
      if (a.qualityId || existing) {
        const {
          rows: [linked],
        } = await db.query<{
          config: QualityPolicy;
          decision: QualityResult;
          result_id: string;
          source_rev: number;
        }>(
          `SELECT v.config,s.decision,s.result_id,s.source_rev
        FROM ek_quality_samples s JOIN ek_quality_versions v ON v.space=s.space AND v.id=s.version_id
        JOIN ek_traces t ON t.space=s.space AND t.id=s.trace_id
        WHERE s.space=$1 AND s.trace_id=$2 AND s.valid AND NOT s.cleaned AND t.q_rev=s.source_rev AND
        (s.result_id=$3 OR EXISTS (SELECT 1 FROM ek_quality_issues l WHERE l.space=s.space AND l.result_id=s.result_id AND l.issue_id=$4))`,
          [p.id, a.traceId, a.qualityId ?? null, existing?.id ?? null],
        );
        if (linked?.config.trajectory && linked.decision.trajectory) {
          const { clock, ...config } = linked.config.trajectory;
          constraints = {
            config,
            resultId: linked.result_id,
            sourceRev: linked.source_rev,
            violations: linked.decision.trajectory.checks
              .filter((c) => c.state === "fail")
              .map((c) => c.ruleId),
          };
        }
      }
      return {
        ...src,
        ...(constraints ? { constraints } : {}),
        matches: a.item && ds ? findDuplicates(a.item, ds.cases) : [],
      };
    });
  }
  const a = parseAction(conversion, body);
  assertClean({
    description: a.description,
    ...(a.type === "commitIssueCase"
      ? {
          // Dataset UUIDs are opaque lookup keys. Their random suffix can look like a phone
          // number. Keep screening user-authored names, case IDs and all case fields.
          target: a.target.kind !== "create" && uuid.safeParse(a.target.datasetId).success
            ? { ...a.target, datasetId: undefined }
            : a.target,
          reason: a.manualReason,
        }
      : { draft: a.draft }),
  });
  return writeIssue(p, a, async (db, old) => {
    if (
      old &&
      (old.trace_id !== a.traceId ||
        old.span_id !== a.spanId ||
        old.category !== a.category ||
        old.state !== "open")
    )
      conflict("问题已关闭或来源不一致");
    if (old && (await pending(db, p.id, old.id))) conflict("验证期间请勿更换用例");
    if (old?.current_link_id && a.type === "saveIssueDraft") conflict("当前问题已经关联用例");
    const src = await snapshot(
      db,
      p,
      { type: "previewIssueCase", traceId: a.traceId, spanId: a.spanId },
      old,
    );
    if (src.stamp !== a.stamp) conflict("来源已补报，请刷新证据并重新确认");
    if (src.manual && a.type === "commitIssueCase" && !a.manualReason)
      throw Error("请填写手工重建原因及证据局限");
    const id = old?.id ?? randomUUID(),
      revision = (old?.revision ?? 0) + 1;
    if (!old) {
      const inserted = await db.query(
        `INSERT INTO ek_issues(space,id,trace_id,span_id,category,severity,description,source_stamp,source_flags,updated_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
        [
          p.id,
          id,
          a.traceId,
          a.spanId,
          a.category,
          a.severity,
          a.description,
          a.stamp,
          src.flags,
          Date.now(),
        ],
      );
      if (!inserted.rowCount) conflict("该步骤已存在同类问题，请打开原问题");
    }
    if (a.qualityId) {
      const associated = await db.query(
        `INSERT INTO ek_quality_issues(space,result_id,issue_id)
        SELECT s.space,s.result_id,$3 FROM ek_quality_samples s JOIN ek_traces t ON t.space=s.space AND t.id=s.trace_id
        WHERE s.space=$1 AND s.trace_id=$2 AND s.result_id=$4 AND s.valid AND t.q_rev=s.source_rev AND NOT s.cleaned ON CONFLICT(space,result_id,issue_id) DO UPDATE SET issue_id=excluded.issue_id`,
        [p.id, a.traceId, id, a.qualityId],
      );
      if (!associated.rowCount) conflict("质量结果已变更，请重新核对");
    }
    const link = a.type === "commitIssueCase" ? await linkCase(db, p, id, a.target) : undefined;
    if (old?.current_link_id && link?.linkId === old.current_link_id) conflict("已关联当前用例");
    await db.query(
      `UPDATE ek_issues SET severity=$3,description=$4,source_stamp=$5,source_flags=$6,draft=$7,current_link_id=$8,revision=$9,updated_at=$10,cycle=cycle+$11 WHERE space=$1 AND id=$2`,
      [
        p.id,
        id,
        a.severity,
        a.description,
        a.stamp,
        src.flags,
        a.type === "saveIssueDraft" ? a.draft : null,
        link?.linkId,
        revision,
        Date.now(),
        old?.current_link_id ? 1 : 0,
      ],
    );
    return {
      refs: { id, revision, ...link },
      note: a.type === "commitIssueCase" ? a.manualReason : undefined,
    };
  });
}

export async function pending(db: PoolClient, space: string, id: string) {
  return !!(
    await db.query(
      "SELECT 1 FROM ek_issue_verifications WHERE space=$1 AND issue_id=$2 AND result IS NULL",
      [space, id],
    )
  ).rowCount;
}
const phaseSQL = `CASE WHEN state='resolved' THEN '已解决' WHEN state='ignored' THEN '已忽略'
 WHEN current_link_id IS NULL THEN '待补充'
 WHEN EXISTS(SELECT 1 FROM ek_issue_verifications v WHERE v.space=i.space AND v.issue_id=i.id AND v.result IS NULL) THEN '验证中'
 WHEN (SELECT v.result->>'status' FROM ek_issue_verifications v WHERE v.space=i.space AND v.issue_id=i.id AND v.link_id=i.current_link_id AND v.cycle=i.cycle AND v.role='candidate' AND v.mode='live' ORDER BY v.seq DESC LIMIT 1)='pass' THEN '待确认'
 ELSE '待验证' END`;
export async function issueQuery(p: Project, params: URLSearchParams) {
  const db = storage().db,
    view = params.get("view");
  const space = p.id;
  if (view === "issueSources") {
    const ds = params.get("datasetId");
    if (ds)
      return (
        await db.query(
          `SELECT i.id,i.trace_id,i.span_id,i.category,l.case_id,l.kind,l.origin_link_id FROM ek_issue_cases l
 JOIN ek_issues i ON (i.space,i.id)=(l.space,l.issue_id) WHERE l.space=$1 AND l.dataset_id=$2 ORDER BY i.updated_at DESC`,
          [space, key.parse(ds)],
        )
      ).rows;
    const ids = z.array(locator.traceId).max(25).parse(params.getAll("traceId"));
    return (
      await db.query(
        "SELECT id,trace_id,span_id,category FROM ek_issues WHERE space=$1 AND trace_id=ANY($2::text[]) ORDER BY updated_at DESC",
        [space, ids],
      )
    ).rows;
  }
  if (view === "issue") {
    const id = uuid.parse(params.get("id"));
    return transaction(async (client) => {
      const {
        rows: [issue],
      } = await client.query<Issue>(
        `SELECT i.*,${phaseSQL} AS phase FROM ek_issues i WHERE i.space=$1 AND i.id=$2 FOR SHARE`,
        [space, id],
      );
      if (!issue) throw Error("找不到问题");
      const links = (
        await client.query<IssueLink>(
          `SELECT l.*,d.value->>'name' AS name,coalesce((d.value->>'version')::int,1) AS version
 FROM ek_issue_cases l JOIN ek_assets d ON d.space=l.space AND d.kind='datasets' AND d.id=l.dataset_id
 WHERE l.space=$1 AND l.issue_id=$2 ORDER BY l.created_at DESC,d.seq DESC`,
          [space, id],
        )
      ).rows;
      const events = (
        await client.query(
          "SELECT action,note,created_at,cycle,refs FROM ek_issue_events WHERE space=$1 AND issue_id=$2 ORDER BY seq DESC",
          [space, id],
        )
      ).rows;
      const sourceAvailable = !!(
        await client.query("SELECT 1 FROM ek_traces WHERE space=$1 AND id=$2", [
          space,
          issue.trace_id,
        ])
      ).rowCount;
      return { issue, links, events, sourceAvailable } satisfies IssueDetail;
    });
  }
  if (view !== "issues") throw Error("不支持的查询");
  const get = (k: string) => params.get(k)?.trim().slice(0, 256) ?? "";
  const offset = z.coerce
    .number()
    .int()
    .min(0)
    .max(10000000)
    .parse(get("offset") || 0);
  const { rows } = await db.query<Issue>(
    `SELECT * FROM (SELECT id,trace_id,span_id,category,severity,description,source_flags,updated_at,${phaseSQL} AS phase
 FROM ek_issues i WHERE space=$1 AND ($2='' OR category=$2) AND ($3='' OR severity=$3)
 AND strpos(lower(concat_ws(' ',id,trace_id,description,source_flags->>'agent')),lower($4))>0) s
 WHERE $5='' OR phase=$5 ORDER BY updated_at DESC,id DESC LIMIT 26 OFFSET $6`,
    [space, get("category"), get("severity"), get("q"), get("phase"), offset],
  );
  return { rows: rows.slice(0, 25), more: rows.length > 25 };
}
