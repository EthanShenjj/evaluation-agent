import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { local } from "./local-request";
import { fromOtlp, otlpFailure, OtlpTooLarge } from "./otlp";
import { openProject, ProjectError, spaceSchema } from "./projects";
import { ingest, queryTraces, TraceError } from "./trace-store";
import { ingestSchema } from "./tracing";

const limit = 4 * 1024 * 1024;
class TooLarge extends Error {}
async function read(req: Request) {
  const reader = req.body?.getReader();
  let size = 0;
  const parts: Uint8Array[] = [];
  if (reader)
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new TooLarge();
      }
      parts.push(part.value);
    }
  const body = Buffer.concat(parts);
  if (req.headers.get("content-encoding") !== "gzip") return body;
  try {
    return gunzipSync(body, { maxOutputLength: limit });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new TooLarge();
    throw e;
  }
}
export async function traceRequest(req: Request, otlp = false) {
  const type = req.headers.get("content-type")?.split(";")[0].trim();
  const binary = otlp && type === "application/x-protobuf";
  const proto = { "Content-Type": "application/x-protobuf" };
  function fail(status: number, message: string) {
    const error = { code: status === 503 ? 14 : status === 403 ? 7 : 3, message };
    if (binary)
      return new Response(Buffer.from(otlpFailure.encode(error).finish()), {
        status,
        headers: proto,
      });
    return Response.json(otlp ? error : { error: message }, { status });
  }
  if (!local(req)) return fail(403, "仅接受本机同源请求");
  const params = new URL(req.url).searchParams;
  const space = params.get("space") ?? "local";
  if (!spaceSchema.safeParse(space).success || params.getAll("space").length > 1)
    return fail(400, "项目无效");
  let parsed;
  if (req.method === "POST") {
    if (!binary && type !== "application/json") return fail(415, "不支持的内容类型");
    if (!["gzip", "identity"].includes(req.headers.get("content-encoding") ?? "identity"))
      return fail(415, "不支持的压缩格式");
    try {
      const bytes = await read(req);
      const data = otlp ? { spans: fromOtlp(bytes, binary) } : JSON.parse(bytes.toString());
      if (!otlp || data.spans.length) {
        // Drop undefined optional properties before comparing replayed spans with stored JSON.
        parsed = ingestSchema.parse(JSON.parse(JSON.stringify(data))).spans;
      }
    } catch (e) {
      if (e instanceof OtlpTooLarge)
        return fail(413, "OTLP 超过 1000 个节点或展开后资源属性超过 8 MiB");
      if (e instanceof TooLarge) return fail(413, "请求超过 4 MiB");
      return fail(
        400,
        e instanceof z.ZodError ? e.issues[0].path.join(".") + " 格式不正确" : "无法解析轨迹",
      );
    }
  }
  try {
    const p = await openProject(space);
    if (req.method === "GET") {
      const result = await queryTraces(p.id, params);
      return result
        ? Response.json(result, { headers: { "Cache-Control": "no-store" } })
        : fail(404, "轨迹不存在");
    }
    const result = parsed ? await ingest(p.id, parsed) : {};
    if (binary) return new Response(new Uint8Array(), { headers: proto });
    return Response.json(otlp ? {} : result);
  } catch (e) {
    if (e instanceof TraceError || e instanceof ProjectError) return fail(400, e.message);
    return fail(503, "轨迹存储不可用，请检查本机服务并运行 npm run storage:up");
  }
}
