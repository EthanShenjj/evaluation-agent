import { parse } from "protobufjs";
import { z } from "zod";
import { MAX_BYTES, TraceInputError } from "./trace-store";
import { spanLabels, type TraceSpan } from "./traces";

// Wire fields from the OpenTelemetry trace service descriptors (opentelemetry-proto 1.42.1).
// Flattened namespaces, with enums represented by their OTLP/JSON integer values.
const request = parse(`
syntax = "proto3";
message ArrayValue { repeated AnyValue values=1; }
message KeyValueList { repeated KeyValue values=1; }
message AnyValue { string stringValue=1; bool boolValue=2; int64 intValue=3; double doubleValue=4; ArrayValue arrayValue=5; KeyValueList kvlistValue=6; bytes bytesValue=7; }
message KeyValue { string key=1; AnyValue value=2; }
message Resource { repeated KeyValue attributes=1; uint32 droppedAttributesCount=2; }
message InstrumentationScope { string name=1; string version=2; repeated KeyValue attributes=3; uint32 droppedAttributesCount=4; }
message Event { fixed64 timeUnixNano=1; string name=2; repeated KeyValue attributes=3; uint32 droppedAttributesCount=4; }
message Link { bytes traceId=1; bytes spanId=2; string traceState=3; repeated KeyValue attributes=4; uint32 droppedAttributesCount=5; fixed32 flags=6; }
message Status { string message=2; int32 code=3; }
message Span {
  bytes traceId=1; bytes spanId=2; string traceState=3; bytes parentSpanId=4; fixed32 flags=16;
  string name=5; int32 kind=6; fixed64 startTimeUnixNano=7; fixed64 endTimeUnixNano=8;
  repeated KeyValue attributes=9; uint32 droppedAttributesCount=10; repeated Event events=11;
  uint32 droppedEventsCount=12; repeated Link links=13; uint32 droppedLinksCount=14; Status status=15;
}
message ScopeSpans { InstrumentationScope scope=1; repeated Span spans=2; string schemaUrl=3; }
message ResourceSpans { Resource resource=1; repeated ScopeSpans scopeSpans=2; string schemaUrl=3; }
message ExportTraceServiceRequest { repeated ResourceSpans resourceSpans=1; }
`).root.lookupType("ExportTraceServiceRequest");

const kvs = z
  .array(z.object({ key: z.string(), value: z.record(z.string(), z.unknown()).optional() }))
  .default([]);
function attrs(pairs: z.infer<typeof kvs>, depth = 0): Record<string, unknown> {
  function read(value: Record<string, unknown>): unknown {
    if (depth > 24) throw new TraceInputError("OTLP 属性嵌套过深");
    if (value.arrayValue)
      return z
        .object({ values: z.array(z.record(z.string(), z.unknown())).default([]) })
        .parse(value.arrayValue)
        .values.map((item) => attrs([{ key: "v", value: item }], depth + 1).v);
    if (value.kvlistValue)
      return attrs(z.object({ values: kvs }).parse(value.kvlistValue).values, depth + 1);
    if (value.intValue != null && Number.isSafeInteger(Number(value.intValue)))
      return Number(value.intValue);
    return (
      value.intValue ??
      value.boolValue ??
      value.stringValue ??
      value.doubleValue ??
      value.bytesValue ??
      null
    );
  }
  return Object.fromEntries(
    pairs.map(({ key, value }) => {
      const raw = read(value ?? {});
      // Decode embedded JSON before redaction, including the original attribute copy.
      return [key, typeof raw === "string" ? content(raw) : raw];
    }),
  );
}

const ns = z
  .union([z.string().regex(/^\d{1,20}$/), z.number().nonnegative()])
  .transform((n) => Number(n) / 1e6);
const otlp = z.object({
  resourceSpans: z
    .array(
      z.object({
        resource: z.object({ attributes: kvs }).optional(),
        scopeSpans: z
          .array(
            z.object({
              scope: z
                .object({
                  name: z.string().optional(),
                  version: z.string().optional(),
                  attributes: kvs,
                })
                .optional(),
              spans: z
                .array(
                  z.object({
                    traceId: z.string(),
                    spanId: z.string(),
                    parentSpanId: z.string().optional(),
                    name: z.string(),
                    startTimeUnixNano: ns,
                    endTimeUnixNano: ns,
                    attributes: kvs,
                    kind: z.number().optional(),
                    status: z
                      .object({
                        code: z.number().int().min(0).max(2).optional(),
                        message: z.string().optional(),
                      })
                      .optional(),
                    events: z
                      .array(z.object({ name: z.string(), timeUnixNano: ns, attributes: kvs }))
                      .default([]),
                    links: z
                      .array(z.object({ traceId: z.string(), spanId: z.string(), attributes: kvs }))
                      .default([]),
                    droppedEventsCount: z.number().optional(),
                    droppedLinksCount: z.number().optional(),
                    droppedAttributesCount: z.number().optional(),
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

const kinds: Record<string, TraceSpan["type"]> = {
  invoke_agent: "agent",
  create_agent: "agent",
  chain: "agent",
  execute_tool: "tool",
  chat: "llm",
  text_completion: "llm",
  generate_content: "llm",
  completion: "llm",
  generation: "llm",
  retriever: "retrieval",
  reranker: "rerank",
  embeddings: "embedding",
};
function content(value: unknown) {
  if (typeof value === "string" && /^[\[{]/.test(value.trim())) {
    try {
      return JSON.parse(value);
    } catch {
      /* non-JSON text */
    }
  }
  return value;
}
export function decodeOtlp(raw: Buffer, binary: boolean) {
  const body = binary
    ? request.toObject(request.decode(raw), { longs: String, bytes: String })
    : JSON.parse(raw.toString());
  const hex = (id: string) => (binary ? Buffer.from(id, "base64").toString("hex") : id);
  const result: unknown[] = [];
  let bytes = 0;
  for (const resource of otlp.parse(body).resourceSpans) {
    const r = attrs(resource.resource?.attributes ?? []);
    for (const scope of resource.scopeSpans) {
      const scopeInfo = {
        name: scope.scope?.name,
        version: scope.scope?.version,
        attributes: attrs(scope.scope?.attributes ?? []),
      };
      for (const s of scope.spans) {
        const a = attrs(s.attributes);
        const lookup = (...keys: string[]) =>
          keys.map((k) => a[k] ?? r[k]).find((v) => v != null && v !== "");
        const str = (...keys: string[]) => {
          const v = lookup(...keys);
          return v == null ? undefined : String(v);
        };
        const num = (...keys: string[]) => {
          const v = lookup(...keys);
          return v == null ? undefined : Number(v);
        };
        const kind = str("openinference.span.kind", "gen_ai.operation.name")?.toLowerCase() ?? "";
        const events = s.events.map((e) => ({
          name: e.name,
          timeMs: e.timeUnixNano,
          attributes: attrs(e.attributes),
        }));
        const exception = events.find((e) => e.name === "exception")?.attributes[
          "exception.message"
        ];
        const links = s.links.map((l) => ({
          traceId: hex(l.traceId),
          spanId: hex(l.spanId),
          attributes: attrs(l.attributes),
        }));
        const span = {
          spanId: hex(s.spanId),
          parentSpanId: s.parentSpanId ? hex(s.parentSpanId) : undefined,
          name: s.name,
          type: Object.hasOwn(spanLabels, kind)
            ? kind
            : Object.hasOwn(kinds, kind)
              ? kinds[kind]
              : "custom",
          startMs: s.startTimeUnixNano,
          endMs: s.endTimeUnixNano,
          status: s.status?.code === 2 ? "error" : s.status?.code === 1 ? "success" : "unset",
          error: s.status?.message || (exception ? String(exception) : undefined),
          agent: str("evalkit.agent.name", "gen_ai.agent.name", "agent.name", "service.name"),
          version: str("evalkit.agent.version", "gen_ai.agent.version", "service.version"),
          sessionId: str("session.id", "gen_ai.conversation.id"),
          platform: str("evalkit.platform") ?? "OTLP",
          sourceRunId: str("evalkit.source_run_id"),
          model: str("llm.model_name", "gen_ai.response.model", "gen_ai.request.model"),
          inputTokens: num("gen_ai.usage.input_tokens", "llm.token_count.prompt"),
          outputTokens: num("gen_ai.usage.output_tokens", "llm.token_count.completion"),
          totalTokens: num("llm.token_count.total"),
          costUsd: num("evalkit.cost_usd", "llm.cost.total"),
          input: content(
            lookup(
              "input.value",
              "gen_ai.input.messages",
              "gen_ai.tool.call.arguments",
              "tool.parameters",
            ),
          ),
          output: content(
            lookup(
              "output.value",
              "gen_ai.output.messages",
              "gen_ai.tool.call.result",
              "retrieval.documents",
            ),
          ),
          partial: !!(s.droppedAttributesCount || s.droppedEventsCount || s.droppedLinksCount),
          events,
          attributes: { ...a, resource: r, scope: scopeInfo, links, kind: s.kind },
        };
        // Normalize optional fields exactly as a JSON sender would, including on retry.
        const json = JSON.stringify({ traceId: hex(s.traceId), spans: [span] });
        bytes += Buffer.byteLength(json);
        if (bytes > MAX_BYTES || result.length >= 1024)
          throw new TraceInputError("OTLP 展开后超过 4 MiB 或 1024 个步骤");
        result.push(JSON.parse(json));
      }
    }
  }
  return result;
}
