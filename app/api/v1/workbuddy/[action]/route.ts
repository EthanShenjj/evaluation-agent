import { project } from "../../../../../lib/storage";
import { checkUpload } from "../../../../../lib/workbuddy/artifacts";
import { toolCall } from "../../../../../lib/workbuddy/attempts";
import { ToolError } from "../../../../../lib/workbuddy/devices";
import { requestSchema } from "../../../../../lib/workbuddy/contracts";
import { ZodError } from "zod";

export const runtime = "nodejs";
const limits = new Map<string, { count: number; until: number }>();
function throttle(key: string) {
  const now = Date.now();
  if (limits.size > 512) for (const [k, v] of limits) if (v.until <= now) limits.delete(k);
  const entry = limits.get(key);
  if (!entry || entry.until <= now) {
    if (limits.size > 512) throw new ToolError(429);
    limits.set(key, { count: 1, until: now + 60000 });
  } else if (++entry.count > 240) throw new ToolError(429);
}
async function bytes(req: Request, max: number) {
  const reader = req.body?.getReader();
  if (!reader) throw new ToolError(400);
  let size = 0;
  const chunks = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw new ToolError(413);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
export async function POST(req: Request, { params }: { params: Promise<{ action: string }> }) {
  try {
    const host = req.headers.get("host") || "";
    const auth = req.headers.get("authorization") ?? "";
    if (
      !/^127\.0\.0\.1(:\d+)?$/.test(host) ||
      req.headers.has("origin") ||
      req.headers.has("sec-fetch-site") ||
      !/^Bearer [0-9a-f]{64}$/.test(auth)
    )
      throw new ToolError(403);
    const token = auth.slice(7);
    throttle(token.slice(0, 12));
    const { action } = await params;
    const port = Number(host.split(":")[1] ?? 80);
    if (action === "artifact") {
      if (req.headers.get("content-type") !== "application/octet-stream") throw new ToolError(415);
      const q = requestSchema.parse(
        JSON.parse(Buffer.from(req.headers.get("x-evalkit") ?? "", "base64url").toString()),
      );
      if (q.type !== "artifact") throw new ToolError(400);
      const p = project("local");
      const file = await checkUpload(p, q, token, await bytes(req, 5242880));
      return Response.json(await toolCall(p, q, token, port, file), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (req.headers.get("content-type") !== "application/json") throw new ToolError(415);
    const q = requestSchema.parse(JSON.parse((await bytes(req, 32768)).toString()));
    if (action !== q.type) throw new ToolError(400);
    const result = await toolCall(project("local"), q, token, port);
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    const status =
      e instanceof ToolError
        ? e.status
        : e instanceof SyntaxError || e instanceof ZodError
          ? 400
          : 503;
    return Response.json({ error: "无法处理本次工具调用，请核对 EvalKit 任务和配对" }, { status });
  }
}
