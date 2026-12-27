import type {
  Condition,
  Edge,
  Prerequisite,
  Target,
  Trajectory,
  TrajectoryRule,
} from "./trajectory";
import type { Call, Evidence, Field } from "./trajectory-evidence";

export const explanations = {
  OK: "符合约束",
  NOT_APPLICABLE: "没有适用的目标调用",
  MISSING_STEP: "未找到所需前置步骤",
  ORDER_VIOLATION: "前置步骤未在目标开始前完成",
  PREREQUISITE_FAILED: "前置调用或条件未通过",
  FIELD_MISMATCH: "字段值不符合约束",
  COUNT_LOW: "调用次数不足",
  COUNT_HIGH: "调用次数超过上限",
  FORBIDDEN_PAIR: "发现禁止的调用组合",
  TOOLS_INCOMPLETE: "请确认完整采集工具调用并补齐步骤",
  TIME_UNCERTAIN: "请补充可比较的起止时间或确认串行顺序",
  FIELD_MISSING: "请补采指定字段",
  FIELD_REDACTED: "字段已遮蔽，请换用脱敏关联键",
  TYPE_MISMATCH: "请核对字段的标量类型",
  AMBIGUOUS_FIELD: "点路径有歧义，请统一采集格式",
  STATUS_UNKNOWN: "请上报工具完成状态",
  MATCH_LIMIT: "候选过多，请缩小范围或添加关联键",
};
export type Code = keyof typeof explanations;
export type TrajectoryState = "pass" | "fail" | "unknown" | "na";
export const trajectoryLabels = {
  pass: "通过",
  fail: "未通过",
  unknown: "证据不足",
  na: "不适用",
  observe: "仅观察",
};
export type Reference = {
  target: string;
  before?: string;
  left?: string;
  right?: string;
  edge?: number;
  alternative?: number;
  chain?: string[];
  deltaMs?: number;
  op?: string;
};
export type TrajectoryCheck = {
  ruleId: string;
  mode: TrajectoryRule["mode"];
  critical: boolean;
  tool: string;
  state: TrajectoryState;
  code: Code;
  targetCount: number;
  violationCount: number;
  evidenceRefs: Reference[];
  lower?: number;
  upper?: number | null;
  limited?: boolean;
};
type Verdict = { state: "pass" | "fail" | "unknown"; code: Code; ref: Reference };
const pass = (target: string): Verdict => ({ state: "pass", code: "OK", ref: { target } });
const fail = (code: Code, ref: Reference): Verdict => ({ state: "fail", code, ref });
const unknown = (code: Code, ref: Reference): Verdict => ({ state: "unknown", code, ref });
const and = (a: Verdict, b: Verdict) =>
  a.state === "fail" ? a : b.state === "fail" ? b : a.state === "unknown" ? a : b;
const field = (c: Call, k: string): Field => c.fields[k] ?? { missing: "FIELD_MISSING" };
function meets(c: Call, condition: Condition): Verdict {
  const { path, op, value } = condition,
    f = field(c, path),
    ref = { target: c.id, left: path, op };
  if ("missing" in f) return unknown(f.missing, ref);
  if (typeof value !== typeof f.value) return unknown("TYPE_MISMATCH", ref);
  const ok =
    op === "eq"
      ? value === f.value
      : op === "neq"
        ? value !== f.value
        : op === "gte"
          ? f.value >= value
          : f.value <= value;
  return ok ? pass(c.id) : fail("FIELD_MISMATCH", ref);
}
function scope(c: Call, t: Target): Verdict {
  if (t.on === "attempt" || c.status === "success") return pass(c.id);
  return c.status === "error" || c.status === "cancelled"
    ? fail("PREREQUISITE_FAILED", { target: c.id })
    : unknown("STATUS_UNKNOWN", { target: c.id });
}
function qualifies(c: Call, step: Prerequisite) {
  let result = scope(c, step);
  for (const cond of step.conditions) result = and(result, meets(c, cond));
  return result.state === "fail" ? fail("PREREQUISITE_FAILED", result.ref) : result;
}
function link(a: Call, b: Call, edge: Edge, order: Evidence["order"]): Verdict {
  const ref: Reference = { before: a.id, target: b.id };
  let r: Verdict = pass(b.id);
  r.ref = ref;
  if (order === "serial") {
    if (a.index >= b.index) return fail("ORDER_VIOLATION", ref);
  } else if (order === "clock" && a.end != null && b.start != null) {
    ref.deltaMs = b.start - a.end;
    if (ref.deltaMs < 0) return fail("ORDER_VIOLATION", ref);
    if (!ref.deltaMs) r = unknown("TIME_UNCERTAIN", ref);
  } else r = unknown("TIME_UNCERTAIN", ref);
  for (const [left, right] of edge.equal) {
    const x = field(a, left),
      y = field(b, right),
      pair = { ...ref, left, right, op: "eq" };
    if ("missing" in x || "missing" in y)
      r = and(
        r,
        unknown("missing" in x ? x.missing : "missing" in y ? y.missing : "FIELD_MISSING", pair),
      );
    else if (typeof x.value !== typeof y.value) r = and(r, unknown("TYPE_MISMATCH", pair));
    else if (x.value !== y.value) return fail("FIELD_MISMATCH", pair);
  }
  return r;
}

type Layer = { call: Call; result: Verdict; chain: string[] };
const rank = { fail: 0, unknown: 1, pass: 2 };
// An unequal value of the same type cannot satisfy this edge. Keep one
// representative for diagnostics. Missing and differently typed keys can
// still produce an unknown match, so they must remain candidates.
function indexLayer(layer: Layer[], edge: Edge) {
  const [left, right] = edge.equal[0] ?? [];
  if (!left || layer.length < 16) return () => layer;
  const buckets = new Map<unknown, Layer[]>(),
    types = new Map<string, Layer[]>(),
    missing: Layer[] = [];
  for (const prev of layer) {
    const f = field(prev.call, left);
    if ("missing" in f) {
      missing.push(prev);
      continue;
    }
    const key = f.value,
      kind = typeof key;
    if (!buckets.has(key)) buckets.set(key, []);
    if (!types.has(kind)) types.set(kind, []);
    buckets.get(key)!.push(prev);
    types.get(kind)!.push(prev);
  }
  return (c: Call) => {
    const k = field(c, right);
    if ("missing" in k) return layer;
    const exact = buckets.get(k.value) ?? [];
    if (exact.length === layer.length) return layer;
    const candidates = [...exact, ...missing];
    for (const [kind, group] of types) if (kind !== typeof k.value) candidates.push(...group);
    const group = types.get(typeof k.value);
    if (group && group.length > exact.length) {
      const different = group.find((x) => {
        const f = field(x.call, left);
        return "value" in f && f.value !== k.value;
      });
      if (different) candidates.push(different);
    }
    return candidates;
  };
}
// One strongest prefix per actual call. Every outgoing constraint depends only on that call.
function paths(
  rule: Extract<TrajectoryRule, { kind: "path" | "forbidPair" }>,
  targets: Call[],
  calls: (t: string) => Call[],
  e: Evidence,
  budget: { left: number },
) {
  const pair = rule.kind === "forbidPair";
  const alternatives = pair ? [{ steps: [rule.before], edges: [rule.edge] }] : rule.alternatives;
  const best = new Map<string, Verdict>();
  for (const [alternative, a] of alternatives.entries()) {
    let layer: Layer[] = calls(a.steps[0].tool).map((call) => ({
      call,
      result: qualifies(call, a.steps[0]),
      chain: [call.id],
    }));
    for (let edge = 0; edge < a.steps.length; edge++) {
      const next = a.steps[edge + 1],
        to = next ? calls(next.tool) : targets;
      const out: Layer[] = [],
        candidates = indexLayer(layer, a.edges[edge]);
      if (!next && !layer.length)
        for (const target of targets)
          if (!best.has(target.id))
            best.set(target.id, fail("MISSING_STEP", { target: target.id, alternative, edge }));
      for (const b of to) {
        if (!next && best.get(b.id)?.state === "pass") continue;
        const own = next ? qualifies(b, next) : pass(b.id);
        let winner: Layer | undefined;
        for (const prev of candidates(b)) {
          if (prev.call.id === b.id) continue;
          if (--budget.left < 0) return best;
          const relation = link(prev.call, b, a.edges[edge], e.order);
          const prefix = and(prev.result, relation);
          const candidate = own.state === "pass" ? prefix : and(prefix, own);
          const chain = [...prev.chain, b.id];
          const ref = { ...candidate.ref, alternative, edge: candidate.ref.edge ?? edge, chain };
          if (
            !winner ||
            rank[candidate.state] > rank[winner.result.state] ||
            (candidate.state === "fail" &&
              winner.result.state === "fail" &&
              prev.result.state === "pass" &&
              relation.state === "fail" &&
              winner.result.code === "PREREQUISITE_FAILED")
          ) {
            winner = { call: b, result: { ...candidate, ref }, chain };
          }
          if (winner.result.state === "pass") break;
        }
        if (!winner)
          winner = {
            call: b,
            result: fail("MISSING_STEP", { target: b.id, edge, alternative }),
            chain: [b.id],
          };
        if (next) out.push(winner);
        else {
          const old = best.get(b.id);
          if (!old || rank[winner.result.state] > rank[old.state]) best.set(b.id, winner.result);
        }
      }
      layer = out;
    }
  }
  return best;
}

function count(
  rule: Extract<TrajectoryRule, { kind: "count" }>,
  targets: Call[],
  complete: boolean,
  check: TrajectoryCheck,
) {
  let lower = 0,
    maybe = 0;
  const groups = new Map<unknown, string[]>(),
    refs: Reference[] = [];
  for (const c of targets) {
    const match = scope(c, rule.target);
    if (match.state === "fail") continue;
    const key = rule.groupBy ? field(c, rule.groupBy) : { value: true };
    if (match.state === "unknown" || "missing" in key) {
      maybe++;
      check.code =
        match.state === "unknown" ? match.code : "missing" in key ? key.missing : "FIELD_MISSING";
      check.evidenceRefs = [{ target: c.id, left: rule.groupBy }];
      continue;
    }
    const ids = groups.get(key.value) ?? [];
    ids.push(c.id);
    groups.set(key.value, ids);
    lower = Math.max(lower, ids.length);
    if (rule.max != null && ids.length > rule.max)
      refs.push({ target: c.id, before: ids.length > 1 ? ids[0] : undefined, left: rule.groupBy });
  }
  const upper = complete ? lower + maybe : Infinity;
  check.lower = lower;
  check.upper = Number.isFinite(upper) ? upper : null;
  check.targetCount = targets.length;
  if (refs.length || upper < (rule.min ?? 0)) {
    check.state = "fail";
    check.code = refs.length ? "COUNT_HIGH" : "COUNT_LOW";
    check.violationCount = refs.length || 1;
    check.evidenceRefs = refs.slice(0, 3);
  } else if (lower >= (rule.min ?? 0) && upper <= (rule.max ?? Infinity)) {
    check.state = "pass";
    check.code = "OK";
    check.evidenceRefs = [];
  } else {
    check.state = "unknown";
    if (!complete) check.code = "TOOLS_INCOMPLETE";
  }
  return check;
}

function evaluate(
  r: TrajectoryRule,
  e: Evidence,
  calls: (tool: string) => Call[],
): TrajectoryCheck {
  const check: TrajectoryCheck = {
    ruleId: r.id,
    mode: r.mode,
    critical: r.critical,
    tool: r.target.tool,
    state: "na",
    code: "NOT_APPLICABLE",
    targetCount: 0,
    violationCount: 0,
    evidenceRefs: [],
  };
  const candidates = calls(r.target.tool);
  if (r.kind === "count") return count(r, candidates, e.complete, check);
  const targets: Call[] = [],
    results: Verdict[] = [];
  for (const t of candidates) {
    const applies = and(scope(t, r.target), r.when ? meets(t, r.when) : pass(t.id));
    if (applies.state === "unknown") results.push(applies);
    if (applies.state === "pass") targets.push(t);
  }
  check.targetCount = targets.length;
  const budget = { left: 16000 };
  const bound = r.kind !== "field" && targets.length ? paths(r, targets, calls, e, budget) : null;
  if (budget.left < 0) check.limited = true;
  for (const t of targets) {
    if (r.kind === "field") {
      results.push(meets(t, r.condition));
      continue;
    }
    const match = bound?.get(t.id) ?? fail("MISSING_STEP", { target: t.id });
    if (match.state === "pass")
      results.push(r.kind === "path" ? match : fail("FORBIDDEN_PAIR", match.ref));
    else if (check.limited) results.push(unknown("MATCH_LIMIT", { target: t.id }));
    else if (match.state === "unknown") results.push(match);
    else if (!e.complete) results.push(unknown("TOOLS_INCOMPLETE", match.ref));
    else results.push(r.kind === "path" ? match : pass(t.id));
  }
  if (!e.complete && !results.some((x) => x.state === "unknown"))
    results.push(unknown("TOOLS_INCOMPLETE", { target: targets[0]?.id ?? "" }));
  if (!results.length && r.kind === "forbidPair" && !r.when)
    return { ...check, code: "OK" as const, state: "pass" as const };
  const bad = results.filter((x) => x.state === "fail");
  check.violationCount = bad.length;
  const first = bad[0] ?? results.find((x) => x.state === "unknown") ?? results[0];
  if (first) {
    check.state = first.state;
    check.code = first.code;
    check.evidenceRefs = results
      .filter((x) => x.state === first.state && x.ref.target)
      .slice(0, 3)
      .map((x) => x.ref);
  }
  return check;
}

export function matchTrajectory(p: Trajectory, e: Evidence) {
  const byTool = new Map<string, Call[]>();
  for (const c of e.calls) {
    if (!byTool.has(c.tool)) byTool.set(c.tool, []);
    byTool.get(c.tool)!.push(c);
  }
  const checks = p.rules.map((r) => evaluate(r, e, (tool) => byTool.get(tool) ?? []));
  const must = checks.filter((c) => c.mode === "must");
  const passed = must.filter((c) => c.state === "pass").length,
    failed = must.filter((c) => c.state === "fail").length;
  const gaps = must.filter((c) => c.state === "unknown").length;
  const state: keyof typeof trajectoryLabels = !must.length
    ? "observe"
    : failed
      ? "fail"
      : gaps
        ? "unknown"
        : passed
          ? "pass"
          : "na";
  const priority = (c: TrajectoryCheck) =>
    c.state === "fail" ? (c.critical ? 0 : 1) : c.state === "unknown" ? 2 : 3;
  const indices = new Map(
    e.calls.map((c) => [
      c.id,
      e.order === "serial" ? c.index : e.order === "clock" ? (c.start ?? Infinity) : Infinity,
    ]),
  );
  const first = checks
    .filter((c) => priority(c) < 3)
    .sort(
      (a, b) =>
        priority(a) - priority(b) ||
        (indices.get(a.evidenceRefs[0]?.target) ?? Infinity) -
          (indices.get(b.evidenceRefs[0]?.target) ?? Infinity),
    )[0];
  return {
    algorithm: 1,
    complete: e.complete,
    order: e.order,
    state,
    passed,
    failed,
    gaps,
    unsafe: must.some((c) => c.critical && c.state === "fail"),
    score: passed + failed ? (100 * passed) / (passed + failed) : null,
    first: first?.ruleId,
    checks,
  };
}
export type TrajectoryResult = ReturnType<typeof matchTrajectory>;
