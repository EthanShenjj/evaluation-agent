import { after } from "next/server";
import { z } from "zod";
import { local } from "../../../lib/local-request";
import { openProject } from "../../../lib/store";
import { labRead, labCommand, AccessDenied, runReview } from "../../../lib/lab";

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}
async function handle(req: Request) {
  const auth = req.headers.get("authorization");
  if (!local(req) || (req.method === "GET" && auth))
    return json({ error: "仅接受本机同源请求" }, 403);
  try {
    const q = new URL(req.url).searchParams;
    if (q.getAll("space").length !== 1) return json({ error: "需要指定唯一项目" }, 400);
    const p = await openProject(q.get("space"));
    if (req.method === "GET") return json(await labRead(p, q));
    if (!req.headers.get("content-type")?.includes("application/json"))
      return json({ error: "需要 JSON" }, 415);
    const reader = req.body?.getReader();
    const chunks: Uint8Array[] = [];
    let n = 0;
    if (reader)
      while (true) {
        const r = await reader.read();
        if (r.done) break;
        n += r.value.length;
        if (n > 4 * 1024 * 1024) {
          await reader.cancel();
          return json({ error: "请分批提交，每批最多 4 MiB" }, 413);
        }
        chunks.push(r.value);
      }
    const b = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return json(await labCommand(p, b, auth, (r) => after(() => runReview(p, r))));
  } catch (e) {
    if (e instanceof AccessDenied) return json({ error: "采集未授权、项目或租约不符合" }, 403);
    if (e instanceof z.ZodError)
      return json({ error: "字段不符合要求 " + e.issues[0]?.path.join(".") }, 400);
    if (e instanceof Error && !("code" in e) && !(e instanceof SyntaxError))
      return json({ error: e.message }, 400);
    return json({ error: "请求或存储异常，请检查 JSON 与本地服务" }, 400);
  }
}
export const GET = handle;
export const POST = handle;
