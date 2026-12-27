import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { authenticatedSpace, MAX_BYTES, saveTraces, TraceInputError } from "./trace-store";
import { decodeOtlp } from "./otlp";

async function read(req: Request) {
  const chunks: Buffer[] = [];
  const reader = req.body?.getReader();
  let total = 0;
  if (reader)
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BYTES) {
        await reader.cancel();
        return;
      }
      chunks.push(Buffer.from(value));
    }
  const body = Buffer.concat(chunks);
  if (req.headers.get("content-encoding") === "gzip")
    return gunzipSync(body, { maxOutputLength: MAX_BYTES });
  return body;
}

export async function ingest(req: Request, otlp: boolean) {
  const fail = (status: number, message: string) =>
    Response.json(
      otlp ? { code: status === 401 ? 16 : status === 503 ? 14 : 3, message } : { error: message },
      { status },
    );
  const match = /^Bearer (ek_[a-f0-9]{64})$/i.exec(req.headers.get("authorization") ?? "");
  try {
    const space = match && (await authenticatedSpace(match[1]));
    if (!space) return fail(401, "无效的项目采集密钥");
    const mime = req.headers.get("content-type")?.split(";")[0].trim();
    const binary = otlp && mime === "application/x-protobuf";
    if (
      (!binary && mime !== "application/json") ||
      !["gzip", "identity"].includes(req.headers.get("content-encoding") ?? "identity")
    )
      return fail(415, "不支持的采集格式或压缩方式");
    if (Number(req.headers.get("content-length")) > MAX_BYTES)
      return fail(413, "上报不能超过 4 MiB");
    let batches: unknown[];
    try {
      const raw = await read(req);
      if (!raw) return fail(413, "上报不能超过 4 MiB");
      batches = otlp ? decodeOtlp(raw, binary) : [JSON.parse(raw.toString())];
    } catch (e) {
      if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE")
        return fail(413, "解压后超过 4 MiB");
      return fail(
        400,
        e instanceof TraceInputError ? e.message : "无法解析链路，请检查数据格式、ID 和时间戳",
      );
    }
    const saved = await saveTraces(space, batches);
    if (binary)
      return new Response(new Uint8Array(), {
        headers: { "Content-Type": "application/x-protobuf" },
      });
    return Response.json(otlp ? {} : saved);
  } catch (e) {
    if (e instanceof z.ZodError) return fail(400, "链路字段无效 " + e.issues[0].path.join("."));
    if (e instanceof TraceInputError) return fail(400, e.message);
    return fail(503, "链路存储暂不可用，请检查 PostgreSQL 和表结构");
  }
}
