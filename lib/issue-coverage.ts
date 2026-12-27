import { z } from "zod";
import { storage, type Project } from "./storage";
import { policies } from "./gates";
import type { Dataset } from "./engine";
import type { GatePolicy } from "./gate";

export type Coverage = {
  agent: string;
  rules: {
    name: string;
    version: number;
    coverage: string;
    dataset: string;
    draft?: string;
    last?: string;
  }[];
  plans: { name: string; enabled: boolean; dataset: string; coverage: string }[];
};
export async function issueCoverage(p: Project, id: string | null): Promise<Coverage> {
  const db = storage().db;
  const {
    rows: [link],
  } = await db.query(
    `SELECT l.*,d.value->>'name' AS name, i.source_flags->>'agent' AS agent,
 (SELECT v.info->'versions'->0->>'name' FROM ek_issue_verifications x JOIN ek_jobs v ON v.space=x.space AND v.id=x.job_id
 WHERE x.space=i.space AND x.issue_id=i.id AND x.link_id=l.id AND x.cycle=i.cycle AND x.role='candidate' ORDER BY x.seq DESC LIMIT 1) AS candidate
 FROM ek_issues i JOIN ek_issue_cases l ON l.space=i.space AND l.id=i.current_link_id
 JOIN ek_assets d ON d.space=i.space AND d.id=l.dataset_id AND d.kind='datasets'
 WHERE i.space=$1 AND i.id=$2`,
    [p.id, z.uuid().parse(id)],
  );
  if (!link) throw Error("问题没有关联用例");
  const agent: string = link.candidate || link.agent;
  const { rows: versions } = await db.query<{
    id: string;
    version: number;
    has_case: boolean;
    included: boolean;
  }>(
    `
 SELECT d.id,coalesce((d.value->>'version')::int,1) AS version,
 EXISTS(SELECT 1 FROM json_array_elements(d.value->'cases') c WHERE c->>'id'=$3) AS has_case,
 EXISTS(SELECT 1 FROM ek_issue_cases l WHERE l.space=d.space AND l.dataset_id=d.id AND l.origin_link_id=$4 AND l.case_id=$3 AND l.case_digest=$5) AS included
 FROM ek_assets d WHERE d.space=$1 AND d.kind='datasets' AND d.value->>'name'=$2`,
    [p.id, link.name, link.case_id, link.origin_link_id, link.case_digest],
  );
  const lookup = new Map(versions.map((v) => [v.id, v]));
  function state(id: string, critical: string[] = []) {
    const v = lookup.get(id);
    return !v?.has_case
      ? "未包含"
      : !v.included
        ? "规则已变更或来源不连续"
        : critical.includes(link.case_id)
          ? "关键用例"
          : "包含但非关键";
  }
  const label = (id: string) =>
    lookup.has(id) ? link.name + " v" + lookup.get(id)!.version : "其他评测集";
  const { rows: checks } = await db.query(
    "SELECT DISTINCT ON(policy_id,version) policy_id,version,outcome FROM ek_gate_checks WHERE space=$1 ORDER BY policy_id,version,seq DESC",
    [p.id],
  );
  const rules = (await policies(p.id)).flatMap((row) => {
    const active = row.enabled && row.active?.agentName === agent ? row.active : undefined;
    const describe = (c: GatePolicy) => state(c.datasetId, c.critical);
    const draft =
      row.draft.agentName === agent && lookup.get(row.draft.datasetId)?.included
        ? describe(row.draft)
        : undefined;
    if (!active && !draft) return [];
    return [
      {
        name: active?.name ?? row.draft.name,
        version: active ? row.version : 0,
        dataset: active ? label(active.datasetId) : label(row.draft.datasetId),
        coverage: active ? describe(active) : "未启用",
        draft:
          draft &&
          (!active || active.datasetId !== row.draft.datasetId || draft !== describe(active))
            ? draft
            : undefined,
        last: active
          ? checks.find((x) => x.policy_id === row.id && x.version === row.version)?.outcome
          : undefined,
      },
    ];
  });
  const { rows } = await db.query(
    `SELECT enabled,config->'template'->>'name' AS name,config->'request'->'data'->>'datasetId' AS dataset FROM ek_schedules WHERE space=$1`,
    [p.id],
  );
  const plans = rows
    .filter((r) => lookup.has(r.dataset))
    .map((r) => ({
      name: r.name,
      enabled: r.enabled,
      dataset: label(r.dataset),
      coverage: lookup.get(r.dataset)?.included ? "已包含" : state(r.dataset),
    }));
  return { agent, rules, plans };
}
