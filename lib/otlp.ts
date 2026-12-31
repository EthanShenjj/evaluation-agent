import { parse } from "protobufjs";
import { z } from "zod";

// Wire-compatible subset of opentelemetry-proto trace/v1 and common/v1.
// Unknown fields (events, links, schema URLs, ...) are skipped by protobuf.
const root = parse(`syntax="proto3";
message Export { repeated ResourceSpans resourceSpans=1; }
message ResourceSpans { Resource resource=1; repeated ScopeSpans scopeSpans=2; }
message Resource { repeated Entry attributes=1; }
message ScopeSpans { repeated Span spans=2; }
message Span {
  bytes traceId=1; bytes spanId=2; bytes parentSpanId=4; string name=5;
  fixed64 startTimeUnixNano=7; fixed64 endTimeUnixNano=8;
  repeated Entry attributes=9; Status status=15;
}
message Status { string message=2; int32 code=3; }
message Entry { string key=1; Value value=2; }
message Value {
  oneof value {
    string stringValue=1; bool boolValue=2; int64 intValue=3; double doubleValue=4;
    ArrayValue arrayValue=5; KeyValueList kvlistValue=6; bytes bytesValue=7;
  }
}
message ArrayValue { repeated Value values=1; }
message KeyValueList { repeated Entry values=1; }
message Failure { int32 code=1; string message=2; }`).root;
export const otlpExport = root.lookupType("Export");
export const otlpFailure = root.lookupType("Failure");
const entries = z
  .array(z.object({ key: z.string(), value: z.record(z.string(), z.json()) }))
  .default([]);
const nanos = z
  .union([z.string().regex(/^\d{1,20}$/), z.number().nonnegative().refine(Number.isInteger)])
  .transform((v) => Number(v) / 1e6);
const wireId = z.string();
const request = z.object({
  resourceSpans: z
    .array(
      z.object({
        resource: z.object({ attributes: entries }).optional(),
        scopeSpans: z
          .array(
            z.object({
              spans: z
                .array(
                  z.object({
                    traceId: wireId,
                    spanId: wireId,
                    parentSpanId: wireId.optional(),
                    name: z.string(),
                    startTimeUnixNano: nanos,
                    endTimeUnixNano: nanos,
                    attributes: entries,
                    status: z
                      .object({ code: z.number().optional(), message: z.string().optional() })
                      .optional(),
                  }),
                )
                .default([]),
            }),
          )
          .default([]),
      }),
    )
    .default([]),
});
type JsonValue = z.infer<ReturnType<typeof z.json>>;
function unpack(value: Record<string, JsonValue>): JsonValue {
  if (value.arrayValue)
    return z
      .object({ values: z.array(z.record(z.string(), z.json())).default([]) })
      .parse(value.arrayValue)
      .values.map(unpack);
  if (value.kvlistValue)
    return attributes(z.object({ values: entries }).parse(value.kvlistValue).values);
  return (
    value.stringValue ??
    value.intValue ??
    value.doubleValue ??
    value.boolValue ??
    value.bytesValue ??
    null
  );
}
function attributes(list: z.infer<typeof entries>): Record<string, JsonValue> {
  return Object.fromEntries(list.map((v) => [v.key, unpack(v.value)]));
}
function category(operation: unknown) {
  const op = String(operation ?? "").toLowerCase();
  if (op.includes("tool")) return "tool";
  if (op.includes("agent")) return "agent";
  if (op.includes("retriev")) return "retriever";
  if (/llm|chat|completion|generate_content|embedding/.test(op)) return "llm";
  return op === "chain" ? "chain" : "other";
}
export class OtlpTooLarge extends Error {}
export function fromOtlp(bytes: Buffer, binary: boolean) {
  const data = binary
    ? otlpExport.toObject(otlpExport.decode(bytes), { longs: String, bytes: String })
    : JSON.parse(bytes.toString());
  const hex = (v: string) => (binary ? Buffer.from(v, "base64").toString("hex") : v);
  // Bound the expanded size too. Resource metadata is repeated on every stored span.
  let remaining = 8 * 1024 * 1024,
    count = 0;
  return request.parse(data).resourceSpans.flatMap((r) => {
    const resource = attributes(r.resource?.attributes ?? []);
    const bytes = Buffer.byteLength(JSON.stringify(resource));
    return r.scopeSpans.flatMap((scope) =>
      scope.spans.map((s) => {
        remaining -= bytes;
        if (remaining < 0 || ++count > 1000) throw new OtlpTooLarge();
        const a = { ...resource, ...attributes(s.attributes) };
        const tokens = a["llm.token_count.total"] ?? a["gen_ai.usage.total_tokens"];
        const prompt = a["gen_ai.usage.input_tokens"],
          answer = a["gen_ai.usage.output_tokens"];
        const cost = a["gen_ai.usage.cost"] ?? a["evalkit.cost"];
        return {
          traceId: hex(s.traceId),
          spanId: hex(s.spanId),
          parentSpanId: s.parentSpanId ? hex(s.parentSpanId) : undefined,
          name: s.name,
          kind: category(
            a["openinference.span.kind"] ?? a["gen_ai.operation.name"] ?? a["evalkit.kind"],
          ),
          startTime: s.startTimeUnixNano,
          endTime: s.endTimeUnixNano,
          agent: a["gen_ai.agent.name"] ?? a["service.name"],
          version: a["service.version"],
          environment: a["deployment.environment.name"] ?? a["deployment.environment"],
          status: s.status?.code === 2 ? "error" : s.status?.code === 1 ? "ok" : "unset",
          error: s.status?.code === 2 ? s.status.message : undefined,
          input: a["input.value"] ?? a["gen_ai.input.messages"] ?? a.input,
          output: a["output.value"] ?? a["gen_ai.output.messages"] ?? a.output,
          tokens:
            tokens != null
              ? Number(tokens)
              : prompt != null || answer != null
                ? Number(prompt ?? 0) + Number(answer ?? 0)
                : undefined,
          cost: cost == null ? undefined : Number(cost),
          attributes: a,
        };
      }),
    );
  });
}
