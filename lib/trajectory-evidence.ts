import type { Execution } from "./engine";
import type { TraceDetail } from "./traces";
import { masked, requiredPaths, type Trajectory } from "./trajectory";

export type ReasonMissing =
  "FIELD_MISSING" | "FIELD_REDACTED" | "TYPE_MISMATCH" | "AMBIGUOUS_FIELD";
export type Field = { value: string | number | boolean } | { missing: ReasonMissing };
export type Call = {
  id: string;
  tool: string;
  rawTool: string;
  status: string;
  start?: number;
  end?: number;
  index: number;
  fields: Record<string, Field>;
};
export type Evidence = { complete: boolean; order: "unknown" | "clock" | "serial"; calls: Call[] };

function read(source: unknown, path: string): Field {
  const parts = path.split(".");
  let v = source;
  for (let i = 0; i < parts.length; i++) {
    if (!v || typeof v !== "object" || Array.isArray(v)) return { missing: "FIELD_MISSING" };
    const o = v as Record<string, unknown>,
      key = parts[i],
      tail = parts.slice(i).join(".");
    if (i && tail !== key && Object.hasOwn(o, tail)) {
      if (Object.hasOwn(o, key)) return { missing: "AMBIGUOUS_FIELD" };
      v = o[tail];
      break;
    }
    if (!Object.hasOwn(o, key)) return { missing: "FIELD_MISSING" };
    v = o[key];
  }
  if (v === "[AMBIGUOUS]") return { missing: "AMBIGUOUS_FIELD" };
  if (v == null || (typeof v === "string" && !v.trim())) return { missing: "FIELD_MISSING" };
  if (typeof v === "string" && masked(v)) return { missing: "FIELD_REDACTED" };
  if (
    (typeof v === "string" && v.length <= 2000 && !v.includes("\0")) ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v))
  )
    return { value: v };
  return { missing: "TYPE_MISMATCH" };
}
function projector(p: Trajectory) {
  const byTool = new Map<string, { tool: string; fields: [string, string][] }>();
  for (const [tool, paths] of requiredPaths(p.rules)) {
    const b = p.bindings[tool];
    byTool.set(b?.tool ?? tool, {
      tool,
      fields: [...paths].map((path) => [path, b?.fields?.[path] ?? path]),
    });
  }
  return (name: string, source: unknown) => {
    const spec = byTool.get(name);
    if (!spec) return;
    return {
      tool: spec.tool,
      rawTool: name,
      fields: Object.fromEntries(
        spec.fields.map(([path, raw]) => [path, read(source, raw)]),
      ) as Record<string, Field>,
    };
  };
}
export function offlineEvidence(
  r: Pick<Execution, "trace" | "traceMeta" | "error">,
  p: Trajectory,
): Evidence {
  const project = projector(p),
    calls: Call[] = [];
  r.trace.forEach(({ tool, ok, evidence: e }, index) => {
    const data = project(tool, e);
    if (data)
      calls.push({
        ...data,
        index,
        id: e?.id ?? "#" + (index + 1),
        status: ok ? "success" : "error",
        start: e?.startMs,
        end: e?.endMs,
      });
  });
  if (r.traceMeta?.order === "clock")
    calls.sort(
      (a, b) =>
        (a.start ?? Infinity) - (b.start ?? Infinity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  return {
    complete: !!r.traceMeta?.completeTools && !r.error,
    order: r.traceMeta?.order ?? "unknown",
    calls,
  };
}
export function onlineEvidence(
  trace: TraceDetail,
  p: Trajectory,
  completeTools: boolean,
): Evidence {
  const project = projector(p),
    calls: Call[] = [];
  for (const s of trace.spans) {
    if (s.type !== "tool") continue;
    const data = project(s.name, s);
    if (data)
      calls.push({
        ...data,
        index: 0,
        id: s.spanId,
        status: s.status,
        start: s.startMs,
        end: s.endMs,
      });
  }
  calls.sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    complete: completeTools && !trace.partial && !trace.spans.some((s) => s.partial),
    order: p.clock ? "clock" : "unknown",
    calls,
  };
}

// Preserve only rule inputs in offline jobs and archives. The compact projection is idempotent.
export function minimizeRecord(r: Execution, p?: Trajectory): Execution {
  if (!r.trace.some((s) => s.evidence)) return r;
  const project = p && projector(p);
  return {
    ...r,
    trace: r.trace.map((s) => {
      if (!s.evidence) return s;
      const { id, startMs, endMs } = s.evidence;
      const evidence: NonNullable<typeof s.evidence> = { id, startMs, endMs };
      const data = project?.(s.tool, s.evidence);
      if (data && p)
        for (const [path, f] of Object.entries(data.fields)) {
          const raw = p.bindings[data.tool]?.fields?.[path] ?? path;
          if ("missing" in f && f.missing === "FIELD_MISSING") continue;
          const [root, ...keys] = raw.split(".");
          const key = root as "attributes" | "input" | "output";
          const o = (evidence[key] ??= {});
          // Keep the source keys so a subsequent preview can re-use this projection.
          o[keys.join(".")] =
            "value" in f
              ? f.value
              : f.missing === "FIELD_REDACTED"
                ? "[REDACTED]"
                : f.missing === "AMBIGUOUS_FIELD"
                  ? "[AMBIGUOUS]"
                  : [];
        }
      return { ...s, evidence };
    }),
  };
}
